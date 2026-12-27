// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountContext } from '@/lib/accounts';
import { appendHistory } from '@/lib/bridge-sdk/bridge-history';
import BridgePanel from './BridgePanel';

const context = accountContext({ wallet_id: 'wallet', account_names: [null, 'Savings'] }, 'mainnet', new URLSearchParams());
const request = vi.fn<(_url: string, init: RequestInit) => Promise<Response>>();
const receive = (address: string) => Response.json({ ok: true, result: [{ purpose: 'Receive', used: false, address }] });
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Mintlayer account' }), { target: { value } });
vi.mock('@/lib/bridge-sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/bridge-sdk')>(),
  createBridgeSdk: () => ({ getConfig: async () => { throw new Error('offline'); }, getFees: async () => ({}) }),
}));
beforeEach(() => {
  document.body.dataset.walletId = context.walletId;
  document.body.dataset.network = context.network;
  request.mockReset().mockImplementation(async () => Response.json({ ok: true, result: [] }));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url === '/api/rpc' ? request(url, init) : Response.json({ ok: true }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
});

it('requires a choice in all mode and binds the requested receive address to account 1', async () => {
  request.mockResolvedValueOnce(receive('savings-address'));
  render(<BridgePanel context={context} />);
  expect(screen.queryByText('Use my ML address')).toBeNull();
  expect(screen.queryByRole('radiogroup')).toBeNull();
  choose('1');
  const input = screen.getByLabelText('Your Mintlayer address (receiver)');
  fireEvent.change(input, { target: { value: 'external-address' } });
  expect(input).toHaveValue('external-address');
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Use my ML address'));
  expect(await screen.findByDisplayValue('savings-address')).toBeVisible();
  const [, init] = request.mock.calls[0];
  expect(init.headers).toMatchObject({ 'X-Nexus-Wallet': 'wallet', 'X-Nexus-Network': 'mainnet', 'X-Nexus-Account': '1' });
  expect(JSON.parse(String(init.body))).toEqual({ method: 'address_show', params: { account: 1, include_change_addresses: false } });
  choose('0');
  expect(input).toHaveValue('');
});

it('ignores a delayed address lookup after switching accounts', async () => {
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  render(<BridgePanel context={context} />);
  choose('1');
  fireEvent.click(screen.getByText('Use my ML address'));
  choose('0');
  const input = screen.getByLabelText('Your Mintlayer address (receiver)');
  fireEvent.change(input, { target: { value: 'current-address' } });
  await act(async () => finish(receive('old-address')));
  expect(input).toHaveValue('current-address');
  expect(input).toBeEnabled();
});

it('clears a previous recipient when the wallet address lookup fails', async () => {
  render(<BridgePanel context={{ ...context, scope: 1 }} />);
  const input = document.getElementById('bridge-receiver')!;
  fireEvent.change(input, { target: { value: 'previous-recipient' } });
  fireEvent.click(screen.getByText('Use my ML address'));
  expect(await screen.findByText(/could not load.*receive address/i)).toBeInTheDocument();
  expect(input).toHaveValue('');
});

it.each(['endpoint mismatch', 'unverified wallet'])('keeps shared history accessible without deposit controls on %s', async reason => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  appendHistory({ uuid: 'orphan-example', asset: 'ML', direction: 'm2e', receiver: 'receiver', amount: '12', startedAt: new Date().toISOString() });
  render(reason === 'endpoint mismatch' ? <BridgePanel readOnly context={{ ...context, scope: 1 }} /> : <BridgePanel />);
  expect(screen.getByText(/Bridge deposits are disabled/)).toBeInTheDocument();
  fireEvent.click(await screen.findByText(/Recent bridges on this browser \(1\)/));
  expect(screen.getByText('12 ML')).toBeVisible();
  expect(screen.queryByRole('radiogroup')).toBeNull();
  expect(screen.queryByRole('button', { name: /Connect MetaMask|to bridge/ })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
