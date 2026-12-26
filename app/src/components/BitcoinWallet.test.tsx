// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import BitcoinWallet from './BitcoinWallet';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('does not present an existing wallet as a successful creation', async () => {
  let exists = false;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/bitcoin/wallet') {
      exists = true;
      return Response.json({ ok: false, error: 'Wallet already exists' }, { status: 409 });
    }
    if (path === '/api/bitcoin/overview') return Response.json({ status: { walletExists: exists, network: 'regtest' }, transactions: null });
    return Response.json({});
  });
  render(<BitcoinWallet advancedUi />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create independent wallet' }));
  fireEvent.change(screen.getByLabelText('2FA code for new wallet'), { target: { value: '012345' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create new wallet' }));
  await screen.findByText('Transactions');
  expect(screen.queryByText(/could not confirm creation/i)).toBeInTheDocument();
  expect(screen.queryByText(/No transactions yet/)).toBeNull();
});

it('reviews a Bitcoin payment before asking for a code and sends only the confirmed details', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/bitcoin/overview') return Response.json({ transactions: [], status: {
      walletExists: true, walletLoaded: true, network: 'regtest', node: { reachable: true, blocks: 20, headers: 20, synced: true },
    } });
    if (path === '/api/bitcoin/fee-estimate') return Response.json({ satPerVb: { '1': 7 } });
    if (path === '/api/bitcoin/send') { send(JSON.parse(String(init?.body))); return Response.json({ txid: 'fixture' }); }
    return Response.json({});
  });
  render(<BitcoinWallet advancedUi />);
  fireEvent.change(await screen.findByLabelText('To address'), { target: { value: 'fixture-recipient' } });
  fireEvent.change(screen.getByLabelText('Amount (BTC)'), { target: { value: '0.015' } });
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
  const review = screen.getByRole('button', { name: 'Review payment' });
  fireEvent.click(review);
  expect(await screen.findByRole('dialog')).toHaveTextContent('fixture-recipient');
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '654321' } });
  fireEvent.click(screen.getByText('Cancel'));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(review);
  const code = await screen.findByLabelText('Authenticator code');
  expect(code).toHaveValue('');
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send 0.015 BTC' }));
  await screen.findByText('fixture');
  expect(send).toHaveBeenCalledExactlyOnceWith({address: 'fixture-recipient', amount_btc: '0.015', fee_rate_sat_vb: 7, totp_code: '123456'});
});

it('does not mistake an unavailable history for an empty wallet', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ status: { walletExists: true, network: 'regtest' }, transactions: null }));
  render(<BitcoinWallet advancedUi />);
  await screen.findByText('Transactions');
  expect(screen.queryByText(/No transactions yet/)).toBeNull();
  expect(screen.getByText(/history unavailable/i)).toBeInTheDocument();
});

it('never infers a seed link from an existing independent wallet', async () => {
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/bitcoin/link-seed') return Response.json({ ok: false, error: 'Wallet already exists' }, { status: 409 });
    if (path === '/api/bitcoin/overview') return Response.json({ status: { walletExists: false, network: 'testnet' } });
    return Response.json({});
  });
  render(<BitcoinWallet advancedUi />);
  fireEvent.click(await screen.findByRole('button', { name: 'Link Mintlayer seed' }));
  fireEvent.change(screen.getByLabelText('Mintlayer wallet password'), { target: { value: 'fixture' } });
  fireEvent.change(screen.getByLabelText('2FA code'), { target: { value: '012345' } });
  fireEvent.click(screen.getByRole('button', { name: /Link BTC wallet/ }));
  expect(await screen.findByText(/cannot confirm.*linked/i)).toBeInTheDocument();
  expect(screen.queryByText(/already linked/i)).toBeNull();
});

it('blocks creation while an archival mode switch is in flight', async () => {
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/bitcoin/overview') return Response.json({ status: { walletExists: false, network: 'testnet', node: { reachable: true, pruned: true, blocks: 1, headers: 1 } } });
    if (path === '/api/features/enable') return new Promise(() => {});
    return Response.json({});
  });
  render(<BitcoinWallet advancedUi isDesktop />);
  fireEvent.click(await screen.findByRole('button', { name: /Switch to Full Archival/ }));
  expect(screen.getByRole('button', { name: 'Create independent wallet' })).toBeDisabled();
});

it('does not refresh over the only copy of a newly generated phrase', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/bitcoin/wallet') return Response.json({ ok: true, mnemonic: 'one two three four five six seven eight nine ten eleven twelve' });
    if (path === '/api/bitcoin/overview') {
      if (++reads > 1) throw new Error('offline');
      return Response.json({ status: { walletExists: false, network: 'testnet' } });
    }
    return Response.json({});
  });
  render(<BitcoinWallet advancedUi />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create independent wallet' }));
  fireEvent.change(screen.getByLabelText('2FA code for new wallet'), { target: { value: '012345' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create new wallet' }));
  expect(await screen.findByText('Back up your seed phrase')).toBeInTheDocument();
  expect(reads).toBe(1);
});

it.each([401, 403])('submits a separate creation code and shows HTTP %i factor errors inline', async status => {
  const fetcher = vi.fn(async (path: string) => {
    if (path === '/api/bitcoin/wallet') return Response.json({ ok: false, error: 'Check the code' }, { status });
    if (path === '/api/bitcoin/overview') return Response.json({ status: { walletExists: false, network: 'testnet' } });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BitcoinWallet advancedUi />);
  const open = await screen.findByRole('button', { name: 'Create independent wallet' });
  expect(screen.queryByLabelText(/2FA code/)).toBeNull();
  fireEvent.click(open);
  const input = screen.getByLabelText('2FA code for new wallet');
  const button = screen.getByRole('button', { name: 'Create new wallet' });
  expect(button).toBeDisabled();
  fireEvent.change(input, { target: { value: '012345' } });
  fireEvent.click(button);
  expect(await screen.findByText('Check the code')).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/bitcoin/wallet', expect.objectContaining({
    body: JSON.stringify({ seed: null, totp_code: '012345' }),
  }));
  expect(input).toHaveValue('');
});
