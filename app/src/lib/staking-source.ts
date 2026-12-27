import { indexerBaseUrl } from './indexer';
import { selectedAccounts, AccountUnavailable, accountContext, type AccountContext } from './accounts';
import { listCreatedBlocksPage, walletInfo, type CreatedBlock } from './wallet-rpc';
import { refreshStakingHistory, readStakingHistory, type HistoryQuery } from './staking-history';
import { walletEpoch, walletNetwork, withWalletRead, selectedWallet, verifySelectedWallet } from './wallet-selection';

function seconds(raw: unknown): number | null {
  const time = raw && typeof raw === 'object' && 'timestamp' in raw ? raw.timestamp : raw;
  return typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time <= 253402300799 ? time : null;
}

/** Resolve only IDs supplied by the verified wallet. No public explorer fallback. */
export async function resolveTimestamp(block: CreatedBlock): Promise<number | null> {
  if (!/^[a-f0-9]{64}$/i.test(block.id)) return null;
  if (process.env.INDEXER_ENABLED === 'true') {
    try {
      const res = await fetch(`${indexerBaseUrl()}/api/v2/block/${block.id}/header`, {
        redirect: 'error', signal: AbortSignal.timeout(1200),
      });
      const time = res.ok ? seconds((await res.json()).timestamp) : null;
      if (time !== null) return time;
    } catch { /* An offline or catching-up indexer can fall back to the local node. */ }
  }
  const { NODE_RPC_URL: url, NODE_RPC_USERNAME: user, NODE_RPC_PASSWORD: password } = process.env;
  if (!url || !user || !password) return null;
  try {
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'chainstate_get_block_json', params: [block.id] }),
    });
    if (!res.ok) return null;
    const { result } = await res.json();
    return result?.id === block.id && result.height === block.height ? seconds(result.timestamp) : null;
  } catch { return null; }
}

export function historyQuery(params: URLSearchParams): HistoryQuery {
  const days = Number(params.get('days') ?? '30');
  const offset = Number(params.get('offset') ?? '0');
  const day = params.get('day') || undefined;
  const poolId = params.get('pool') || undefined;
  if (['days', 'day', 'pool', 'offset', 'wallet'].some(k => params.getAll(k).length > 1) ||
      (days !== 30 && days !== 90 && days !== 365) || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000 ||
      (poolId !== undefined && !/^[a-z0-9]{10,120}$/i.test(poolId))) throw new RangeError('Invalid history filter');
  if (day !== undefined) {
    const date = new Date(`${day}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new RangeError('Invalid UTC date');
  }
  return { days, day, poolId, offset, limit: 50 };
}

const loading = new Map<string, Promise<void>>();
/** Coalesce per account, including overlaps between an individual and an all-accounts tab. */
export async function loadHistory(context: AccountContext, query: HistoryQuery, full = false) {
  const epoch = walletEpoch();
  function verify() {
    if (epoch !== walletEpoch() || context.network !== walletNetwork() || context.walletId !== selectedWallet().id) {
      throw new AccountUnavailable('Wallet changed. Refresh history.');
    }
  }
  const accounts = selectedAccounts(context);
  const days = full ? 'all' : query.days;
  for (let i = 0; i < accounts.length; i += 3) {
    const results = await Promise.allSettled(accounts.slice(i, i + 3).map(({ index }) => {
      const key = JSON.stringify([context.network, context.walletId, epoch, index]);
      const existing = loading.get(key);
      if (existing) return existing;
      const promise = refreshStakingHistory({ ...context, scope: index }, (account, limit, cursor) => withWalletRead(async () => {
        verify();
        const info = await verifySelectedWallet(context.walletId, walletInfo);
        accountContext(info, context.network, new URLSearchParams({ account: String(account) }));
        return listCreatedBlocksPage(account, limit, cursor);
      }), resolveTimestamp,
        { days, maxTimestamps: 16, pageSize: 100 }).finally(() => loading.delete(key));
      loading.set(key, promise);
      return promise;
    }));
    verify();
    if (results.some(r => r.status === 'rejected')) throw new Error('Block history unavailable');
  }
  return withWalletRead(async () => {
    verify();
    const current = await verifySelectedWallet(context.walletId, walletInfo);
    verify();
    if (current.account_names.length !== context.accounts.length) throw new AccountUnavailable('Account list changed.');
    return readStakingHistory(context, query);
  });
}
