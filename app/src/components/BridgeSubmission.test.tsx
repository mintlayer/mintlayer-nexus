// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountContext } from '@/lib/accounts';
import { bech32mEncode } from '@/lib/bridge-sdk';
import BridgePanel from './BridgePanel';

const context = accountContext({ wallet_id: 'wallet', account_names: [null, 'Savings'] }, 'mainnet', new URLSearchParams());
const broadcast = vi.hoisted(() => vi.fn());
vi.mock('@/lib/client-rpc', () => ({ rpc: async () => [] }));
vi.mock('@/lib/bridge-sdk', async load => ({
  ...await load<typeof import('@/lib/bridge-sdk')>(),
  createBridgeSdk: () => ({
    getConfig: async () => ({ network_type: 'mainnet', ml_tokens: { TEST: 'fixture' },
      eth_flavor_specific_config: { '': { m2e: { deposit_tx_destination: 'fixture' } } } }),
    getFees: async () => ({}), broadcastBridgeRequest: broadcast,
  }),
}));
beforeEach(() => {
  document.body.dataset.walletId = context.walletId;
  document.body.dataset.network = context.network;
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
});

async function reviewTransfer(receiver = '0x1111111111111111111111111111111111111111') {
  const button = await screen.findByRole('button', { name: /Review TEST transfer/ });
  expect(document.getElementById('bridge-totp')).toBeNull();
  for (const [id, value] of [['bridge-amount', '2'], ['bridge-receiver', receiver]]) {
    fireEvent.change(document.getElementById(id)!, { target: { value } });
  }
  fireEvent.click(button);
}

it('reviews an explicit external Mintlayer receiver without substituting an account address', async () => {
  vi.stubGlobal('ethereum', { request: async () => ['0x' + '1'.repeat(40)] });
  vi.stubGlobal('fetch', async () => Response.json({ ok: true }));
  const receiver = bech32mEncode('mtc', Array(34).fill(1));
  render(<BridgePanel context={{ ...context, scope: 1 }} />);
  await reviewTransfer(receiver);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent(`Receiver: ${receiver}`);
  expect(dialog).toHaveTextContent('Account 1');
  expect(dialog).not.toHaveTextContent('Mintlayer source');
  expect(broadcast).not.toHaveBeenCalled();
});

it('does not sign a reviewed transfer with a replacement wallet in the document', async () => {
  const request = vi.fn(async (_url: string) => Response.json({ ok: true }));
  vi.stubGlobal('fetch', request);
  render(<BridgePanel isDesktop context={{ ...context, scope: 1 }} />);
  await reviewTransfer();
  fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '123456' } });
  document.body.dataset.walletId = 'replacement';
  fireEvent.click(screen.getByRole('button', { name: 'Send TEST to bridge' }));
  expect(await screen.findByText(/Wallet changed/)).toBeVisible();
  expect(request.mock.calls.some(([url]) => url === '/api/bridge/ml-intent-tx')).toBe(false);
  expect(broadcast).not.toHaveBeenCalled();
});

it('discards the old review and code when the selected account changes', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true }));
  const { rerender } = render(<BridgePanel isDesktop context={{ ...context, scope: 1 }} />);
  await reviewTransfer();
  fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '123456' } });
  rerender(<BridgePanel isDesktop context={{ ...context, scope: 0 }} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.getElementById('bridge-receiver')).toHaveValue('');
  await reviewTransfer();
  expect(await screen.findByLabelText('Authenticator code')).toHaveValue('');
  expect(screen.getByRole('dialog')).toHaveTextContent('Account 0');
  expect(broadcast).not.toHaveBeenCalled();
});

it('signs on the reviewed account and prevents deposits across accounts after a lost acknowledgement', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  let pending: unknown = null;
  const signing = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/bridge/submission') {
      if (init?.body) pending = { id: 'fixture', startedAt: Date.now(), ...JSON.parse(String(init.body)) };
      return Response.json({ ok: true, pending });
    }
    if (url !== '/api/bridge/ml-intent-tx') return Response.json({});
    signing(init?.headers, JSON.parse(String(init?.body)));
    return Response.json({ ok: true, raw_transaction: 'signed-fixture', intent: 'fixture-intent' });
  });
  broadcast.mockRejectedValue(new Error('lost acknowledgement'));
  render(<BridgePanel isDesktop context={context} />);
  const picker = screen.getByRole('combobox', { name: 'Mintlayer account' });
  fireEvent.change(picker, { target: { value: '1' } });
  await reviewTransfer();
  const dialog = await screen.findByRole('dialog', { name: 'Review bridge transfer' });
  expect(dialog).toHaveTextContent('2 TEST');
  expect(dialog).toHaveTextContent('Account 1');
  expect(dialog).toHaveTextContent('0x1111111111111111111111111111111111111111');
  expect(broadcast).not.toHaveBeenCalled();
  fireEvent.change(document.getElementById('bridge-totp')!, { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send TEST to bridge' }));
  await waitFor(() => expect(broadcast).toHaveBeenCalledOnce());
  await screen.findByText(/lost acknowledgement/);
  expect(signing).toHaveBeenCalledWith(
    expect.objectContaining({ 'X-Nexus-Wallet': 'wallet', 'X-Nexus-Account': '1', 'X-Nexus-Network': 'mainnet' }),
    expect.objectContaining({ account: 1 }),
  );
  fireEvent.change(picker, { target: { value: '0' } });
  expect(screen.getByText('Verify the previous deposit before sending again')).toBeVisible();
  expect(screen.getByRole('button', { name: /Review TEST transfer/ })).toBeDisabled();
  cleanup();
  render(<BridgePanel isDesktop context={{ ...context, scope: 0 }} />);
  await reviewTransfer();
  await screen.findByText('Verify the previous deposit before sending again');
  expect(screen.getByRole('button', { name: /Review TEST transfer/ })).toBeDisabled();
  cleanup();
  render(<BridgePanel />);
  await screen.findByText('Verify the previous deposit before sending again');
  expect(screen.queryByRole('radiogroup')).toBeNull();
  fireEvent.click(await screen.findByText(/Recent bridges on this browser/));
  expect(screen.getByText(/Submitted; result unknown/)).toBeVisible();
  expect(broadcast).toHaveBeenCalledOnce();
  expect(signing).toHaveBeenCalledOnce();
  expect([...storage.values(), JSON.stringify(pending)].join('')).not.toMatch(/signed-fixture|fixture-intent|123456/);
});
