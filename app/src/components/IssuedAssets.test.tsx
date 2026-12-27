// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import IssuedAssets from './IssuedAssets';

const accounts = [{ index: 0, name: null }, { index: 1, name: 'Desk' }];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
});

it('reads issued tokens and NFTs with concrete wallet bindings, no writes or management controls', async () => {
  document.body.dataset.walletId = 'A';
  document.body.dataset.network = 'regtest';
  const scan = vi.fn().mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: true, fungible: [{ tokenId: 'id-ft', ticker: 'SLV' }], nfts: [{ tokenId: 'id-nft' }] }));
  vi.stubGlobal('fetch', scan);
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  render(<IssuedAssets accounts={accounts} />);
  expect(await screen.findByText('id-ft')).toBeInTheDocument();
  expect(scan.mock.calls).toEqual(['0', '1'].map(index => ['/api/scan-issued-tokens', { headers: {
    'X-Nexus-Wallet': 'A', 'X-Nexus-Network': 'regtest', 'X-Nexus-Account': index,
  } }]));
  const desk = within(screen.getByText('Desk (#1)').closest('li')!);
  expect(desk.getByText('id-nft')).toBeInTheDocument();
  expect(desk.getByText(/SLV/)).toBeInTheDocument();
  expect(screen.getByText('Account 0').closest('li')).toHaveTextContent(/unavailable/i);
  expect(screen.queryByRole('button')).toBeNull();
  expect(localStorage.setItem).not.toHaveBeenCalled();
});
