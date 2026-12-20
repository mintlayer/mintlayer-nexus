// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { appendHistory } from '@/lib/bridge-sdk/bridge-history';
import BridgePanel from './BridgePanel';

vi.mock('@/lib/client-rpc', () => ({ rpc: async () => [] }));
vi.mock('@/lib/bridge-sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/bridge-sdk')>(),
  createBridgeSdk: () => ({ getConfig: async () => { throw new Error('offline'); }, getFees: async () => ({}) }),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('clears a previous recipient when the wallet address lookup fails', async () => {
  render(<BridgePanel />);
  const input = document.getElementById('bridge-receiver')!;
  fireEvent.change(input, { target: { value: 'previous-recipient' } });
  fireEvent.click(screen.getByText('Use my ML address'));
  expect(await screen.findByText(/could not load.*receive address/i)).toBeInTheDocument();
  expect(input).toHaveValue('');
});

it('keeps history accessible without deposit controls on endpoint mismatch', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  appendHistory({ uuid: 'orphan-example', asset: 'ML', direction: 'm2e', receiver: 'receiver', amount: '12', startedAt: new Date().toISOString() });
  render(<BridgePanel readOnly />);
  expect(screen.getByText(/Bridge deposits are disabled/)).toBeInTheDocument();
  fireEvent.click(await screen.findByText(/Your recent bridges \(1\)/));
  expect(screen.queryByRole('radiogroup')).toBeNull();
  expect(screen.queryByRole('button', { name: /Connect MetaMask|to bridge/ })).toBeNull();
});
