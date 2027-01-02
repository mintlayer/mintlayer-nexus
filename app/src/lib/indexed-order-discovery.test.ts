import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverIndexedOrders } from './indexed-order-discovery';
import { nodeChainstateInfo, showAddresses, walletInfo } from './wallet-rpc';

vi.mock('./wallet-rpc', () => ({ nodeChainstateInfo: vi.fn(), showAddresses: vi.fn(), walletInfo: vi.fn() }));

const address = 'mtc1receive';
const change = 'mtc1change';
const tip = 'a'.repeat(64);
const fetcher = vi.fn<typeof fetch>();
const row = (order_id: string, conclude_destination = address) => ({
  order_id, conclude_destination, frozen: true, concluded: false,
  ask_currency: { type: 'Coin' }, ask_balance: { atoms: '0' }, ask_decimals: 11,
  give_currency: { type: 'Token', token_id: 'mmltk1token' },
  give_balance: { atoms: '9007199254740993' }, give_decimals: null,
});
const page = (orders: unknown[], next_cursor: string | null = null, block_id = tip) => Response.json({
  block_id, block_height: 42, orders, next_cursor, complete: next_cursor === null,
});
const lookup = (known: string[] = []) => discoverIndexedOrders(1, 'wallet-a', 'mainnet', known);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('INDEXER_URL', 'http://127.0.0.1:13000/');
  vi.mocked(showAddresses).mockResolvedValue([address, address, change].map(address => ({
    address, index: '0', purpose: 'Receive', used: true, coins: { atoms: '0', decimal: '0' },
  })));
  vi.mocked(walletInfo).mockResolvedValue({ wallet_id: 'wallet-a', account_names: [null, null] });
  vi.mocked(nodeChainstateInfo).mockResolvedValue({
    best_block_id: tip, best_block_height: 42, best_block_timestamp: { timestamp: 0 },
    median_time: { timestamp: 0 }, is_initial_block_download: false,
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('local indexed order discovery', () => {
  it('walks every destination and cursor, omits wallet-managed orders and keeps exact residual amounts', async () => {
    fetcher.mockResolvedValueOnce(page([row('mordr1known')], 'opaque+=/')).mockResolvedValueOnce(
      page([row('mordr1first')]),
    ).mockResolvedValueOnce(page([row('mordr1second', change)]));
    expect(await lookup(['mordr1known'])).toEqual({ status: 'complete', orders: [
      { id: 'mordr1first', destination: address, frozen: true, askRemaining: '0 ML', giveRemaining: '9007199254740993 atoms (mmltk1token)' },
      { id: 'mordr1second', destination: change, frozen: true, askRemaining: '0 ML', giveRemaining: '9007199254740993 atoms (mmltk1token)' },
    ] });
    expect(showAddresses).toHaveBeenCalledWith(1, true);
    const urls = fetcher.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map(url => url.origin + url.pathname)).toEqual([address, address, change].map(
      a => `http://127.0.0.1:13000/api/v2/address/${a}/orders`,
    ));
    expect(urls[1].searchParams.get('cursor')).toBe('opaque+=/');
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error', cache: 'no-store' });
  });

  it('formats known precision from atoms without trusting an indexer display string', async () => {
    fetcher.mockResolvedValueOnce(page([{
      ...row('mordr1first'),
      give_decimals: 18,
      give_balance: { atoms: '2', decimal: '2' },
    }])).mockResolvedValueOnce(page([]));
    expect(await lookup()).toMatchObject({ status: 'complete', orders: [{ giveRemaining: '0.000000000000000002 mmltk1token' }] });
  });

  it('distinguishes a complete empty result from unavailable', async () => {
    fetcher.mockImplementation(async () => page([]));
    expect(await lookup()).toEqual({ status: 'complete', orders: [] });
  });

  it.each([404, 503])('does not report empty on HTTP %i', async status => {
    fetcher.mockResolvedValueOnce(new Response(null, { status }));
    expect(await lookup()).toEqual({ status: 'unavailable' });
  });

  it('discards partial pages on a stale cursor', async () => {
    fetcher.mockResolvedValueOnce(page([row('mordr1first')], 'next')).mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect(await lookup()).toEqual({ status: 'stale' });
  });

  it('discards results when different destinations report different tips', async () => {
    fetcher.mockResolvedValueOnce(page([row('mordr1first')])).mockResolvedValueOnce(page([], null, 'b'.repeat(64)));
    expect(await lookup()).toEqual({ status: 'stale' });
  });

  it('discards results when the local node and indexer disagree', async () => {
    fetcher.mockImplementation(async () => page([], null, 'b'.repeat(64)));
    expect(await lookup()).toEqual({ status: 'stale' });
  });

  it('discards results if the wallet changed', async () => {
    fetcher.mockImplementation(async () => page([]));
    vi.mocked(walletInfo).mockResolvedValue({ wallet_id: 'wallet-b', account_names: [null, null] });
    expect(await lookup()).toEqual({ status: 'stale' });
  });

  it.each([
    { ...row('mordr1first', change) },
    { ...row('mordr1first'), frozen: null },
    { ...row('mordr1first'), concluded: true },
    { ...row('mordr1first'), ask_balance: { atoms: 1 } },
    { ...row('mordr1first'), give_decimals: 256 },
    { ...row('mordr1first'), give_currency: { type: 'Token' } },
  ])('rejects an invalid row instead of silently skipping it', async badRow => {
    fetcher.mockResolvedValueOnce(page([badRow]));
    expect(await lookup()).toEqual({ status: 'unavailable' });
  });

  it('rejects an incomplete page without a continuation cursor', async () => {
    fetcher.mockResolvedValueOnce(Response.json({
      block_id: tip, block_height: 42, orders: [], complete: false, next_cursor: null,
    }));
    expect(await lookup()).toEqual({ status: 'unavailable' });
  });

  it('rejects a repeated cursor', async () => {
    fetcher.mockResolvedValueOnce(page([row('mordr1first')], 'next')).mockResolvedValueOnce(page([row('mordr1second')], 'next'));
    expect(await lookup()).toEqual({ status: 'unavailable' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
