// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { issuedTokensKey } from './wallet-client';
import { stakeTrade } from './stake-trade-client';
import { tokenManage } from './token-manage-client';
import { rpc } from './client-rpc';

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
});

it('sends the originating document identity on each write, including multipart publication', async () => {
  document.body.dataset.walletId = 'original';
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true, results: [], result: {} }));
  vi.stubGlobal('fetch', send);
  await stakeTrade({ action: 'pool_create', params: {} }, '123456');
  await tokenManage('token_mint', {}, '123456');
  await tokenManage('token_nft_issue_new', {}, '123456', new FormData());
  await rpc('address_show');
  expect(send).toHaveBeenCalledTimes(4);
  for (const [, init] of send.mock.calls) expect(new Headers(init.headers).get('X-Nexus-Wallet')).toBe('original');
  expect(new Headers(send.mock.calls[2][1].headers).has('content-type')).toBe(false);
});

it('does not share issued-token lists across wallets or networks', () => {
  document.body.dataset.network = 'mainnet';
  document.body.dataset.walletId = 'A';
  const key = issuedTokensKey();
  document.body.dataset.walletId = 'B';
  expect(issuedTokensKey()).not.toBe(key);
  document.body.dataset.walletId = 'A';
  document.body.dataset.network = 'testnet';
  expect(issuedTokensKey()).not.toBe(key);
  delete document.body.dataset.walletId;
  expect(issuedTokensKey()).toBeNull();
});
