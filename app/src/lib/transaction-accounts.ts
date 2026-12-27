import { mapAccounts } from './account-snapshots';
import type { AccountContext, WalletAccount } from './accounts';
import { decodeSignedTransaction } from './tx-decoder';
import { getTransactionSignedRaw, listPendingTransactions, listTransactions, type TransactionInfo } from './wallet-rpc';

const HISTORY_LIMIT = 50;
type AttributedTransaction = { id: string; accounts: WalletAccount[] };

/** A transfer between accounts can appear in more than one account's history. */
export async function transactionHistory(context: AccountContext) {
  const { results } = await mapAccounts(context, 4, async ({ index }) => ({
    confirmed: await listTransactions(index, HISTORY_LIMIT),
    pending: await listPendingTransactions(index),
  }));
  const confirmed = new Map<string, TransactionInfo & AttributedTransaction>();
  const pending = new Map<string, AttributedTransaction>();
  for (const result of results) {
    if ('error' in result) return null;
    const { account, value } = result;
    if (!Array.isArray(value.confirmed) || !Array.isArray(value.pending)) return null;
    for (const tx of value.confirmed) {
      const row = confirmed.get(tx.id);
      if (!row) confirmed.set(tx.id, { ...tx, accounts: [account] });
      else if (row.height !== tx.height || row.timestamp.timestamp !== tx.timestamp.timestamp) return null;
      else if (!row.accounts.includes(account)) row.accounts.push(account);
    }
    for (const id of new Set(value.pending)) {
      const row = pending.get(id);
      if (row) row.accounts.push(account);
      else pending.set(id, { id, accounts: [account] });
    }
  }
  // A block may have arrived between reads. Don't offer abandonment on conflicting data.
  for (const id of pending.keys()) if (confirmed.has(id)) return null;

  const latest = [...confirmed.values()].sort((a, b) => b.height - a.height).slice(0, HISTORY_LIMIT);
  const transactions = await Promise.all(latest.map(async tx => {
    const raw = await getTransactionSignedRaw(tx.id, tx.accounts[0].index).catch(() => null);
    return { ...tx, detail: decodeSignedTransaction(raw) };
  }));
  return { transactions, pending: [...pending.values()] };
}
