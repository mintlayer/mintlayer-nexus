import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountUnavailable, accountContext } from './accounts';
import { createAccountSnapshots, mapAccounts } from './account-snapshots';

const context = accountContext({ wallet_id: 'A', account_names: [null, 'Savings', null] }, 'mainnet', new URLSearchParams());
const key = { context, epoch: 1, account: 0, section: 'balance' } as const;
const snapshots = (maxEntries = 10) => createAccountSnapshots<{ balance: number; history: string[] }>({
  freshMs: 10, staleMs: 20, maxEntries,
});

function deferred() {
  let resolve!: (value: number) => void;
  const promise = new Promise<number>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { vi.useRealTimers(); });

describe('createAccountSnapshots', () => {
  it('isolates network, wallet, lifecycle epoch, account and section', async () => {
    const cache = snapshots();
    await cache.read(key, async () => 7);
    for (const other of [
      { ...key, context: { ...context, network: 'testnet' } },
      { ...key, context: { ...context, walletId: 'B' } },
      { ...key, epoch: 2 }, { ...key, account: 1 },
    ]) {
      expect(cache.peek(other)).toBeUndefined();
      await cache.read(other, async () => 3);
    }
    expect(await cache.read({ ...key, section: 'history' }, async () => ['tx'])).toEqual(['tx']);
    expect(cache.peek(key)).toEqual({ value: 7, stale: false });
  });

  it('checks visibility before serving a hit or loading a miss', async () => {
    const cache = snapshots();
    await cache.read(key, async () => 7);
    const load = vi.fn(async () => 1);
    for (const account of [0, -1, 1.5, 3, NaN]) {
      const hidden = { ...key, context: { ...context, scope: 1 }, account };
      expect(() => cache.peek(hidden)).toThrow(AccountUnavailable);
      await expect(cache.read(hidden, load)).rejects.toThrow(AccountUnavailable);
    }
    await expect(cache.read({ ...key, account: 3 }, load)).rejects.toThrow(AccountUnavailable);
    expect(load).not.toHaveBeenCalled();
  });

  it('shares one in-flight load and starts freshness at completion', async () => {
    vi.useFakeTimers();
    const cache = snapshots();
    const pending = deferred();
    const load = vi.fn(() => pending.promise);
    const reads = [cache.read(key, load), cache.read(key, load)];
    vi.advanceTimersByTime(50);
    pending.resolve(0);
    expect(await Promise.all(reads)).toEqual([0, 0]);
    vi.advanceTimersByTime(9);
    expect(await cache.read(key, load)).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('only peeks stale for the configured window; refresh is explicit and awaited', async () => {
    vi.useFakeTimers();
    const cache = snapshots();
    const load = vi.fn(async () => 9);
    await cache.read(key, load);
    vi.advanceTimersByTime(10);
    expect(cache.peek(key)).toEqual({ value: 9, stale: true });
    vi.advanceTimersByTime(19);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.read(key, async () => { throw new Error('offline'); })).rejects.toThrow();
    expect(cache.peek(key)).toEqual({ value: 9, stale: true });
    vi.advanceTimersByTime(1);
    expect(cache.peek(key)).toBeUndefined();
    expect(await cache.read(key, async () => 12)).toBe(12);
  });

  it('never stores failed reads or blocks retries', async () => {
    const cache = snapshots();
    await expect(cache.read(key, () => { throw new Error('offline'); })).rejects.toThrow();
    expect(cache.peek(key)).toBeUndefined();
    expect(await cache.read(key, async () => 5)).toBe(5);
  });

  it('rejects invalidated completions without replacing newer values or clearing other keys', async () => {
    const cache = snapshots();
    const other = { ...key, account: 1 };
    await cache.read(other, async () => 1);
    const pending = deferred();
    const old = cache.read(key, () => pending.promise);
    cache.invalidate(key);
    await cache.read(key, async () => 20);
    pending.resolve(10);
    await expect(old).rejects.toThrow(AccountUnavailable);
    expect(cache.peek(key)?.value).toBe(20);
    expect(cache.peek(other)?.value).toBe(1);
    cache.invalidate();
    expect(cache.peek(key)).toBeUndefined();
    expect(cache.peek(other)).toBeUndefined();
  });

  it('bounds retained entries without evicting in-flight work', async () => {
    const cache = snapshots(1);
    const other = { ...key, account: 1 };
    const pending = deferred();
    const read = cache.read(key, () => pending.promise);
    const load = vi.fn(async () => 2);
    await expect(cache.read(other, load)).rejects.toThrow(AccountUnavailable);
    expect(load).not.toHaveBeenCalled();
    pending.resolve(1);
    await read;
    await cache.read(other, load);
    expect(cache.peek(key)).toBeUndefined();
    expect(cache.peek(other)?.value).toBe(2);
  });
});

describe('mapAccounts', () => {
  it('bounds concurrent reads, preserves order and marks failures without exposing daemon messages', async () => {
    const gates = context.accounts.map(deferred);
    const started: number[] = [];
    const result = mapAccounts(context, 2, async ({ index }) => {
      started.push(index);
      const value = await gates[index].promise;
      if (index === 1) throw new Error('private daemon details');
      return value;
    });
    expect(started).toEqual([0, 1]);
    gates[1].resolve(1);
    gates[2].resolve(2);
    gates[0].resolve(0);
    expect(await result).toEqual({ status: 'partial', results: [
      { account: context.accounts[0], value: 0 },
      { account: context.accounts[1], error: 'unavailable' },
      { account: context.accounts[2], value: 2 },
    ] });
  });

  it('reports complete only for successful selected accounts and rejects invalid limits', async () => {
    const load = vi.fn(async () => 5);
    await expect(mapAccounts(context, 0, load)).rejects.toThrow(RangeError);
    expect(await mapAccounts({ ...context, scope: 1 }, 2, load)).toEqual({
      status: 'complete', results: [{ account: context.accounts[1], value: 5 }],
    });
    expect(load).toHaveBeenCalledTimes(1);
  });
});
