import { AccountUnavailable, selectedAccounts, type AccountContext, type WalletAccount } from './accounts';

if (typeof window !== 'undefined') throw new Error('Account snapshots are server-only.');

export interface SnapshotKey<Section extends string> {
  context: AccountContext;
  epoch: number;
  account: number;
  section: Section;
}

type Entry<T> = {
  cached?: { value: T; savedAt: number };
  pending?: Promise<T>;
};

function snapshotId({ context, epoch, account, section }: SnapshotKey<string>) {
  if (!Number.isSafeInteger(account) || account < 0 || context.accounts[account]?.index !== account
      || (context.scope !== 'all' && context.scope !== account)) {
    throw new AccountUnavailable('Account unavailable. Select an account again.');
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new RangeError('Invalid wallet epoch.');
  return JSON.stringify([context.network, context.walletId, epoch, account, section]);
}

/** Display only. Use a verified context and await read() inside the wallet read lease.
 * peek() never schedules work. staleMs is the additional display window after freshMs. */
export function createAccountSnapshots<Sections>(options: { freshMs: number; staleMs: number; maxEntries: number }) {
  const { freshMs, staleMs, maxEntries } = options;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || freshMs < 0 || staleMs < 0
      || !Number.isFinite(freshMs + staleMs)) throw new RangeError('Invalid snapshot limits.');

  type Section = keyof Sections & string;
  const entries = new Map<string, Entry<unknown>>();

  function lookup<S extends Section>(key: SnapshotKey<S>) {
    const id = snapshotId(key);
    // The section in the serialized key determines the stored value type.
    const entry = entries.get(id) as Entry<Sections[S]> | undefined;
    const cached = entry?.cached;
    const age = cached ? performance.now() - cached.savedAt : Infinity;
    const snapshot = cached && age < freshMs + staleMs ? { value: cached.value, stale: age >= freshMs } : undefined;
    return { id, entry, snapshot };
  }

  function reserve<T>(id: string): Entry<T> {
    if (entries.size >= maxEntries) {
      for (const [oldest, entry] of entries) {
        if (entry.pending) continue;
        entries.delete(oldest);
        break;
      }
      if (entries.size >= maxEntries) throw new AccountUnavailable('Account reads busy. Try again.');
    }
    const entry: Entry<T> = {};
    entries.set(id, entry);
    return entry;
  }

  async function read<S extends Section>(key: SnapshotKey<S>, load: () => Promise<Sections[S]>): Promise<Sections[S]> {
    const { id, entry, snapshot } = lookup(key);
    if (snapshot && !snapshot.stale) return snapshot.value;
    if (entry?.pending) return entry.pending;

    const current = entry ?? reserve<Sections[S]>(id);
    async function refresh() {
      const value = await load();
      if (entries.get(id) !== current) throw new AccountUnavailable('Account snapshot invalidated.');
      current.cached = { value, savedAt: performance.now() };
      return value;
    }
    current.pending = refresh().finally(() => {
      delete current.pending;
      if (!current.cached && entries.get(id) === current) entries.delete(id);
    });
    return current.pending;
  }

  function peek<S extends Section>(key: SnapshotKey<S>) {
    return lookup(key).snapshot;
  }

  function invalidate(key?: SnapshotKey<Section>) {
    if (key) entries.delete(snapshotId(key));
    else entries.clear();
  }

  return { read, peek, invalidate };
}

type Success<T> = { account: WalletAccount; value: T };
type Failure = { account: WalletAccount; error: 'unavailable' };

export async function mapAccounts<T>(context: AccountContext, concurrency: number, read: (account: WalletAccount) => Promise<T>) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('Invalid account concurrency.');
  const accounts = selectedAccounts(context);
  const results: (Success<T> | Failure)[] = [];
  let next = 0;
  async function worker() {
    while (next < accounts.length) {
      const position = next++;
      const account = accounts[position];
      try {
        results[position] = { account, value: await read(account) };
      } catch {
        results[position] = { account, error: 'unavailable' };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(accounts.length, concurrency) }, worker));
  if (results.every(result => 'value' in result)) return { status: 'complete' as const, results };
  return { status: 'partial' as const, results };
}
