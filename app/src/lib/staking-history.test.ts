import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountContext } from './accounts';
import type { BlockCursor, CreatedBlock, CreatedBlocksPage } from './wallet-rpc';

const now = Date.parse('2026-03-01T00:00:00Z') / 1000;
const day = 86400;
const context = (scope = '1', wallet_id = 'wallet', network = 'regtest') =>
  accountContext({ wallet_id, account_names: [null, 'second'] }, network, new URLSearchParams({ account: scope }));
const block = (height: number, id = String(height), pool_id = 'pool'): CreatedBlock => ({ height, id, pool_id });
const timestamp = async ({ height }: CreatedBlock) => now - (100 - height) * day;
const options = { now, pageSize: 2, maxPages: 2, days: 'all' } as const;
function source(rows: CreatedBlock[]) {
  return vi.fn(async (_account: number, limit: number, cursor?: BlockCursor): Promise<CreatedBlocksPage> => {
    const start = cursor ? 1 + rows.findIndex(b => b.id === cursor.id && b.height === cursor.height) : 0;
    if (cursor && !start) throw Error('unexpected cursor');
    const blocks = rows.slice(start, start + limit);
    if (start + blocks.length === rows.length) return { blocks };
    const { height, id } = blocks[blocks.length - 1];
    return { blocks, next_cursor: { height, id } };
  });
}

let history: typeof import('./staking-history');
let temp: string;
beforeEach(async () => {
  vi.stubEnv('PREFS_DB_PATH', ':memory:');
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('network disabled'); }));
  vi.resetModules();
  history = await import('./staking-history');
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (temp) rmSync(temp, { recursive: true, force: true });
});

describe('staking history snapshots', () => {
  it('persists a private prefix and resumes below an exact equal-height cursor after reopening', async () => {
    temp = mkdtempSync(join(tmpdir(), 'staking-history-'));
    const prefs = join(temp, 'private', 'prefs.sqlite');
    vi.stubEnv('PREFS_DB_PATH', prefs);
    const rows = ['f', 'e', 'd', 'c', 'b', 'a'].map(id => block(100, id));
    const list = source(rows);
    const resolve = vi.fn(timestamp);
    await history.refreshStakingHistory(context(), list, resolve, options);
    expect(list).toHaveBeenCalledTimes(2);
    expect(history.readStakingHistory(context(), { now })).toMatchObject({ total: null, complete: false });
    expect(existsSync(prefs)).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(join(temp, 'private')).mode & 0o777).toBe(0o700);
      expect(statSync(`${prefs}.staking-history.sqlite`).mode & 0o777).toBe(0o600);
    }
    vi.resetModules();
    const reopened = await import('./staking-history');
    await reopened.refreshStakingHistory(context(), list, resolve, options);
    expect(list.mock.calls.slice(2)).toEqual([[1, 2, undefined], [1, 2, { height: 100, id: 'c' }]]);
    expect(resolve).toHaveBeenCalledTimes(6);
    const page = reopened.readStakingHistory(context(), { now, limit: 2, offset: 2 });
    expect(page).toMatchObject({ total: 6, hasMore: true, complete: true });
    expect(page.blocks.map(b => b.id)).toEqual(['d', 'c']);
  });

  it('keeps sources separate and filters a combined page by pool and UTC day', async () => {
    const list = vi.fn(async (account: number) => ({ blocks: [block(100, `b${account}`), block(99, `a${account}`, 'other')] }));
    await history.refreshStakingHistory(context('all'), list, async b => b.height === 100 ? now : now - 1, options);
    expect(list.mock.calls.map(([index]) => index)).toEqual([0, 1]);
    expect(history.readStakingHistory(context('all'), { now, poolId: 'other', day: '2026-02-28' })).toMatchObject({
      total: 2, blocks: [{ id: 'a1', account: 1 }, { id: 'a0', account: 0 }],
      pools: [{ account: 0, pool_id: 'other' }, { account: 1, pool_id: 'other' }],
    });
    expect(history.readStakingHistory(context(), { now, day: '2026-03-01' }).blocks.map(b => b.id)).toEqual(['b1']);
    expect(history.readStakingHistory(context(), { now, poolId: 'other', day: '2026-03-01' }).total).toBe(0);
    for (const ctx of [context('1', 'other'), context('1', 'wallet', 'testnet')]) {
      expect(history.readStakingHistory(ctx, { now })).toMatchObject({ blocks: [], total: null, summary: { counts: { 30: null } } });
    }
    expect(() => history.readStakingHistory(context(), { day: '2026-02-30' })).toThrow();
  });

  it('reconciles the canonical head, replaces same-height IDs, drops gaps and rewinds to empty', async () => {
    const rows = [block(100, 'f'), block(100, 'e'), block(99), block(98)];
    const refresh = (blocks: CreatedBlock[], maxPages = 2) => history.refreshStakingHistory(context(), source(blocks), timestamp, { ...options, maxPages });
    const ids = () => history.readStakingHistory(context(), { now }).blocks.map(b => b.id);
    await refresh(rows);
    await refresh([block(100, 'g'), ...rows.slice(1)], 1);
    expect(ids()).toEqual(['g', 'e', '99', '98']);
    const replacement = [block(100, 'g'), block(100, 'd'), block(97)];
    await refresh(replacement, 1);
    expect(ids()).toEqual(['g', 'd']);
    expect(history.readStakingHistory(context(), { now }).total).toBeNull();
    await refresh(replacement);
    expect(ids()).toEqual(['g', 'd', '97']);
    await refresh([block(97)]);
    expect(ids()).toEqual(['97']);
    await refresh([]);
    expect(history.readStakingHistory(context(), { now })).toMatchObject({ total: 0, blocks: [], summary: { counts: { 365: 0 } } });
  });

  it('treats a restarted continuation as a new head; a transport failure never becomes an empty result', async () => {
    const before = source([block(100), block(99), block(98), block(97), block(96)]);
    await history.refreshStakingHistory(context(), before, timestamp, options);
    const after = source([block(100), block(99), block(95)]);
    const restart = vi.fn(async (account: number, limit: number, cursor?: BlockCursor) => ({
      ...await after(account, limit), restarted: !!cursor,
    }));
    await history.refreshStakingHistory(context(), restart, timestamp, options);
    expect(restart).toHaveBeenCalledTimes(2);
    expect(history.readStakingHistory(context(), { now }).blocks.map(b => b.id)).toEqual(['100', '99']);
    await history.refreshStakingHistory(context(), after, timestamp, options);
    await expect(history.refreshStakingHistory(context(), async () => { throw Error('offline'); }, timestamp, options)).rejects.toThrow('offline');
    expect(history.readStakingHistory(context(), { now }).blocks.map(b => b.id)).toEqual(['100', '99', '95']);
  });

  it('hydrates in bounded chunks, retries failures without starving older rows, and never guesses dates', async () => {
    const list = source([block(100), block(99), block(98, '98', 'other')]);
    const resolve = vi.fn(timestamp).mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce(NaN);
    const refresh = () => history.refreshStakingHistory(context(), list, resolve, { ...options, pageSize: 3, maxTimestamps: 1 });
    await refresh();
    expect(resolve).toHaveBeenCalledTimes(1);
    await refresh();
    await refresh();
    expect(resolve.mock.calls.map(([b]) => b.height)).toEqual([100, 99, 98]);
    const partial = history.readStakingHistory(context(), { now, days: 30 });
    expect(partial).toMatchObject({ missingTimestamps: 2, summary: { counts: { 30: null }, lastTimestamp: null } });
    expect(partial.daily[29]).toEqual({ day: '2026-03-01', count: null });
    expect(history.readStakingHistory(context(), { now, day: '2026-03-01' }).total).toBeNull();
    expect(history.readStakingHistory(context(), { now, poolId: 'other' }).summary.counts[30]).toBe(1);
    await refresh();
    await refresh();
    await refresh();
    expect(resolve).toHaveBeenCalledTimes(5);
    expect(history.readStakingHistory(context(), { now })).toMatchObject({ missingTimestamps: 0, summary: { counts: { 30: 3 }, lastTimestamp: now } });
  });

  it('rejects malformed pages and stale concurrent refreshes without replacing the snapshot', async () => {
    const refresh = (list: () => Promise<CreatedBlocksPage>) => history.refreshStakingHistory(context(), list, timestamp, options);
    await expect(refresh(async () => ({ blocks: [block(99), block(100)] }))).rejects.toThrow('Invalid created block page');
    await expect(refresh(async () => ({ blocks: [block(99)], next_cursor: block(98) }))).rejects.toThrow('Invalid created block cursor');
    await expect(refresh(async () => {
      await refresh(async () => ({ blocks: [block(100)] }));
      return { blocks: [] };
    })).rejects.toThrow('History changed');
    expect(history.readStakingHistory(context(), { now }).total).toBe(1);
  });

  it('does not infer a filtered last timestamp from a shallower scan of another account', async () => {
    await history.refreshStakingHistory(context('0'), source([block(98)]), timestamp, options);
    await history.refreshStakingHistory(context('1'), source([block(100, 'a', 'other'), block(99)]), timestamp,
      { ...options, maxPages: 1, pageSize: 1 });
    const filtered = history.readStakingHistory(context('all'), { now, poolId: 'pool' });
    expect(filtered.summary.lastTimestamp).toBeNull();
    expect(filtered.pools[0].lastTimestamp).toBe(now - 2 * day);
  });

  it('does not retry unavailable timestamps multiple times within one pass', async () => {
    const list = source([block(100), block(99), block(98)]);
    const resolve = vi.fn(async () => null);
    await history.refreshStakingHistory(context(), list, resolve, options);
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(history.readStakingHistory(context(), { now }).missingTimestamps).toBe(3);
  });

  it('proves windows only across a known UTC boundary and stops before deeper pages', async () => {
    const list = source([100, 71, 70, 11, 10, 1].map(h => block(h)));
    await history.refreshStakingHistory(context(), list, timestamp, { ...options, days: 30, maxPages: 4 });
    expect(list).toHaveBeenCalledTimes(2);
    const page = history.readStakingHistory(context(), { now, days: 30 });
    expect(page.daily).toHaveLength(30);
    expect(page.daily[0]).toEqual({ day: '2026-01-31', count: 1 });
    expect(page.daily[1].count).toBe(0);
    expect(page.pools[0]).toMatchObject({ counts: { 30: 2, 90: null, 365: null }, lastTimestamp: now });
    expect(history.readStakingHistory(context(), { now, day: '2026-01-31' }).total).toBe(1);
    expect(history.readStakingHistory(context('all'), { now }).summary.counts[30]).toBeNull();
    await history.refreshStakingHistory(context(), list, timestamp, options);
    expect(history.readStakingHistory(context(), { now }).summary.counts).toEqual({ 30: 2, 90: 4, 365: 6 });
  });
});
