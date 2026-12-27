import { afterEach, expect, it, vi } from 'vitest';
import { resolveTimestamp, historyQuery, loadHistory } from './staking-source';
import { withWalletLifecycle } from './wallet-selection';
import { listCreatedBlocksPage, walletInfo } from './wallet-rpc';
vi.mock('./prefs-db', () => ({ getPref: (key: string) => key === 'wallet.selection' ? { id: 'w', file: 'mintlayer.wallet' } : null }));
vi.mock('./wallet-rpc', () => ({ walletInfo: vi.fn(), listCreatedBlocksPage: vi.fn() }));
const block = { id: 'a'.repeat(64), height: 91, pool_id: 'pool' };
const node = () => {
  vi.stubEnv('INDEXER_ENABLED', 'false');
  vi.stubEnv('NODE_RPC_URL', 'http://node-daemon:3030');
  vi.stubEnv('NODE_RPC_USERNAME', 'example');
  vi.stubEnv('NODE_RPC_PASSWORD', 'fixture');
};
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it('uses a local header first without node credentials', async () => {
  node(); vi.stubEnv('INDEXER_ENABLED','true'); vi.stubEnv('INDEXER_URL','http://api-web-server:3000');
  const fetch = vi.fn(async () => Response.json({ timestamp: { timestamp: 1760000000 } }));
  vi.stubGlobal('fetch', fetch);
  expect(await resolveTimestamp(block)).toBe(1760000000);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`http://api-web-server:3000/api/v2/block/${block.id}/header`, expect.objectContaining({ redirect: 'error' }));
});
it('uses Core JSON with a matching block on indexer-free installations', async () => {
  node();
  vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
    expect(opts.redirect).toBe('error');
    expect(JSON.parse(opts.body)).toMatchObject({ method: 'chainstate_get_block_json', params: [block.id] });
    return Response.json({ result: { ...block, timestamp: { timestamp: 1760000000 } } });
  }));
  expect(await resolveTimestamp(block)).toBe(1760000000);
});
it('does not use a different block or invent times when offline', async () => {
  node(); vi.stubGlobal('fetch', vi.fn(async () => Response.json({result:{...block, height: 999, timestamp: 3}})));
  expect(await resolveTimestamp(block)).toBeNull();
  vi.stubEnv('NODE_RPC_URL', '');
  expect(await resolveTimestamp(block)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('holds a lease for listing but not while waiting for timestamps; rejects a changed generation', async () => {
  node(); vi.stubEnv('PREFS_DB_PATH', ':memory:');
  vi.mocked(walletInfo).mockResolvedValue({ wallet_id: 'w', account_names: [null] });
  vi.mocked(listCreatedBlocksPage).mockImplementation(async () => {
    await expect(withWalletLifecycle(async () => {})).rejects.toThrow('progress');
    return { blocks: [block] };
  });
  const write = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => {
    await withWalletLifecycle(async () => { write(); });
    return Response.json({ result: { ...block, timestamp: 1760000000 } });
  }));
  const context = { network: (process.env.NETWORK || 'mainnet').toLowerCase(), walletId: 'w', accounts: [{index: 0, name: null}], scope: 0 };
  await expect(loadHistory(context, {days:30})).rejects.toThrow();
  expect(write).toHaveBeenCalledOnce();
});

it('validates bounded inputs for history filters', () => {
  expect(historyQuery(new URLSearchParams('days=30&offset=50&day=2026-12-01'))).toMatchObject({days:30, offset:50, day:'2026-12-01'});
  for (const invalid of ['days=999','offset=-10','day=2026-02-31','pool=../bad','days=30&days=365']) {
    expect(()=>historyQuery(new URLSearchParams(invalid))).toThrow();
  }
});
