// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { issuedTokensKey } from '@/lib/wallet-client';
import IssuedTokensPanel from './IssuedTokensPanel';
import OwnedNFTsPanel from './OwnedNFTsPanel';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/lib/client-rpc', () => ({ rpc }));
const legacy = 'ml_issued_tokens:regtest:A';
const stored = { tokenId: 'a'.repeat(64), ticker: 'ZERO', decimals: 0, issuedAt: 1, txId: 'pending' };
const scan = vi.fn(async (url: string, _init?: RequestInit) => Response.json(
  url === '/api/indexer-status' ? { up: true } : { ok: true, fungible: [] },
));

beforeEach(() => {
  document.body.dataset.walletId = 'A';
  document.body.dataset.network = 'regtest';
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  localStorage.setItem(legacy, JSON.stringify([stored]));
  vi.stubGlobal('EventSource', class { close() {} });
  vi.stubGlobal('fetch', scan);
  rpc.mockImplementation(async method => method === 'account_balance' ? { tokens: {} } : []);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
});

it('scans and checks pending transactions only for the selected issuer', async () => {
  localStorage.setItem(issuedTokensKey(2)!, JSON.stringify([{ ...stored, ticker: 'TWO' }]));
  render(<IssuedTokensPanel account={2} />);
  expect(await screen.findByText('TWO')).toBeInTheDocument();
  expect(screen.queryByText('ZERO')).toBeNull();
  expect(scan).toHaveBeenCalledWith('/api/scan-issued-tokens', { headers: {
    'X-Nexus-Wallet': 'A', 'X-Nexus-Network': 'regtest', 'X-Nexus-Account': '2',
  } });
  await waitFor(() => expect(rpc).toHaveBeenCalledWith('transaction_list_pending', { account: 2 }));
  expect(rpc).toHaveBeenCalledWith('address_show', { account: 2, include_change_addresses: true });
});

it('keeps the old wallet-only cache visible only for explicit account zero', async () => {
  const first = render(<IssuedTokensPanel account={2} />);
  expect(await screen.findByText(/does not manage any tokens/)).toBeInTheDocument();
  expect(localStorage.getItem(issuedTokensKey(2)!)).toBeNull();
  first.unmount();
  render(<IssuedTokensPanel account={0} />);
  expect(await screen.findByText('ZERO')).toBeInTheDocument();
});

it('reads NFT balances for the selected account', async () => {
  render(<OwnedNFTsPanel account={2} network="regtest" />);
  expect(await screen.findByText(/No NFTs/)).toBeInTheDocument();
  expect(rpc).toHaveBeenCalledWith('account_balance', expect.objectContaining({ account: 2 }));
});
