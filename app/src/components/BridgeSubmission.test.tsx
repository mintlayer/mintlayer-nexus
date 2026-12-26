// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import BridgePanel from './BridgePanel';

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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('prevents a second deposit after a lost request acknowledgement and reload', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  let pending: unknown = null;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/bridge/submission') {
      if (init?.body) pending = { id: 'fixture', startedAt: Date.now(), ...JSON.parse(String(init.body)) };
      return Response.json({ ok: true, pending });
    }
    return url === '/api/bridge/ml-intent-tx'
      ? Response.json({ ok: true, raw_transaction: 'signed-fixture', intent: 'fixture-intent' }) : Response.json({});
  });
  broadcast.mockRejectedValue(new Error('lost acknowledgement'));
  const mount = async () => {
    render(<BridgePanel isDesktop />);
    const button = await screen.findByRole('button', { name: /Review TEST transfer/ });
    expect(document.getElementById('bridge-totp')).toBeNull();
    for (const [id, value] of [['bridge-amount', '2'], ['bridge-receiver', '0x1111111111111111111111111111111111111111']]) {
      fireEvent.change(document.getElementById(id)!, { target: { value } });
    }
    fireEvent.click(button);
  };
  await mount();
  const dialog = await screen.findByRole('dialog', { name: 'Review bridge transfer' });
  expect(dialog).toHaveTextContent('2 TEST');
  expect(dialog).toHaveTextContent('0x1111111111111111111111111111111111111111');
  expect(broadcast).not.toHaveBeenCalled();
  fireEvent.change(document.getElementById('bridge-totp')!, { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send TEST to bridge' }));
  await waitFor(() => expect(broadcast).toHaveBeenCalledOnce());
  await screen.findByText(/lost acknowledgement/);
  cleanup();
  await mount();
  await screen.findByText('Verify the previous deposit before sending again');
  expect(screen.getByRole('button', { name: /Review TEST transfer/ })).toBeDisabled();
  expect(broadcast).toHaveBeenCalledOnce();
  expect([...storage.values()].join('')).not.toContain('signed-fixture');
});
