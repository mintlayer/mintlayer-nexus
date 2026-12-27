import { createAccountSnapshots, mapAccounts } from './account-snapshots';
import { type AccountContext } from './accounts';
import { addAmounts } from './decimal';
import { walletEpoch } from './wallet-selection';
import { getBalance, getStakingStatus, listCreatedBlocksPage, listPendingTransactions, type WalletBalance, type TokenInfo } from './wallet-rpc';

type Amount = WalletBalance['coins'];
type BalanceSection = 'Unlocked' | 'Locked';
const cache = createAccountSnapshots<Record<BalanceSection, WalletBalance>>({ freshMs: 15_000, staleMs: 0, maxEntries: 256 });

function add(left: Amount | undefined, right: Amount): Amount {
  if (!/^\d+$/.test(right.atoms)) throw new TypeError('Invalid balance');
  return {
    atoms: (BigInt(left?.atoms ?? 0) + BigInt(right.atoms)).toString(),
    decimal: addAmounts(left?.decimal ?? '0', right.decimal),
  };
}

export function sumBalances(balances: WalletBalance[]): WalletBalance {
  const tokens: WalletBalance['tokens'] = Object.create(null);
  let coins: Amount = { atoms: '0', decimal: '0' };
  for (const balance of balances) {
    coins = add(coins, balance.coins);
    for (const [id, amount] of Object.entries(balance.tokens)) tokens[id] = add(tokens[id], amount);
  }
  return { coins, tokens };
}

/** Called inside a verified wallet lease. A partial balance is never a total. */
export async function readBalances(context: AccountContext, section: BalanceSection) {
  const epoch = walletEpoch();
  const batch = await mapAccounts(context, 4, ({ index: account }) => cache.read({ context, epoch, account, section }, async () => {
    const value = await getBalance(account, section);
    return sumBalances([value]);
  }));
  if (epoch !== walletEpoch()) return { rows: [], total: null };
  const rows = batch.results.flatMap(row => 'value' in row ? [row] : []);
  const total = batch.status === 'complete' ? sumBalances(rows.map(row => row.value)) : null;
  return { rows, total };
}

export function tokenMetadata(ids: string[], results: (TokenInfo | null)[]) {
  const allowed = new Set(ids);
  const metadata = new Map<string, TokenInfo>();
  for (const info of results) {
    const id = info?.content?.token_id;
    if (!info || !id || !ids.includes(id)) continue;
    if (!allowed.delete(id)) metadata.delete(id);
    else metadata.set(id, info);
  }
  return metadata;
}

export async function readActivity(context: AccountContext) {
  const { results } = await mapAccounts(context, 4, async ({ index }) => {
    const [status, pending, history] = await Promise.all([
      getStakingStatus(index).catch(() => null),
      listPendingTransactions(index).catch(() => null),
      listCreatedBlocksPage(index, 100).catch(() => null),
    ]);
    return { status, pending, history };
  });
  const statuses = results.map(row => 'value' in row ? row.value.status : null);
  const pending = new Set<string>();
  const blocks = new Set<string>();
  let truncated = false, hasPending = true, hasHistory = true;
  for (const row of results) {
    const value = 'value' in row ? row.value : null;
    if (!Array.isArray(value?.pending)) hasPending = false;
    else for (const tx of value.pending) pending.add(tx);
    if (!Array.isArray(value?.history?.blocks)) hasHistory = false;
    else {
      for (const block of value.history.blocks) {
        if (typeof block?.id !== 'string' || !block.id) hasHistory = false;
        else blocks.add(block.id);
      }
      truncated ||= !!value.history.next_cursor;
    }
  }
  return {
    statuses,
    staking: statuses.every(s => s === 'Staking' || s === 'NotStaking') ? statuses.filter(s => s === 'Staking').length : null,
    pending: hasPending ? pending.size : null,
    blocks: hasHistory ? `${blocks.size.toLocaleString()}${truncated ? '+' : ''}` : null,
  };
}
