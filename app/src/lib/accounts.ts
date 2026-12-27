export type AccountScope = number | 'all';
export type WalletAccount = { index: number; name: string | null };
export interface AccountContext {
  walletId: string;
  network: string;
  accounts: WalletAccount[];
  scope: AccountScope;
}

export class AccountUnavailable extends Error {}

export function accountLabel(account: WalletAccount): string {
  return account.name?.trim() || `Account ${account.index}`;
}

function accountIndex(value: unknown, count: number): number | null {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(value)) return null;
  const index = Number(value);
  return index < count && index < 2 ** 31 ? index : null;
}

/** Build only from the wallet_info result that passed the active-wallet check. */
export function accountContext(
  info: { wallet_id: string; account_names?: unknown }, network: string, query: URLSearchParams,
): AccountContext {
  const names = info.account_names;
  if (!info.wallet_id || !network || !Array.isArray(names) || !names.length) {
    throw new AccountUnavailable('Account list unavailable. Refresh the wallet.');
  }
  // Null entries are unnamed accounts. Filtering would silently renumber them.
  const accounts = Array.from(names, (name: unknown, index) => {
    if (name !== null && typeof name !== 'string') throw new AccountUnavailable('Invalid account list.');
    return { index, name };
  });
  const selection = query.getAll('account');
  const scope = !selection.length || selection[0] === 'all'
    ? accounts.length === 1 ? 0 : 'all'
    : accountIndex(selection[0], accounts.length);
  if (selection.length > 1 || scope === null) throw new AccountUnavailable('Account unavailable. Select an account again.');
  return { walletId: info.wallet_id, network, accounts, scope };
}

export function selectedAccounts(context: AccountContext): WalletAccount[] {
  return context.scope === 'all' ? context.accounts : [context.accounts[context.scope]];
}

export function accountTarget(context: AccountContext, target: { walletId: unknown; network: unknown; account: unknown }): number | null {
  if (target.walletId !== context.walletId || target.network !== context.network) return null;
  const index = accountIndex(target.account, context.accounts.length);
  return context.scope === 'all' || index === context.scope ? index : null;
}

export function requestAccount(context: AccountContext, headers: Headers): number | null {
  return accountTarget(context, {
    walletId: headers.get('X-Nexus-Wallet'), network: headers.get('X-Nexus-Network'),
    account: headers.get('X-Nexus-Account'),
  });
}

/** Only same-application paths; a block cursor belongs to the previous scope. */
export function accountPath(path: string, scope: AccountScope): string {
  const url = new URL(path, 'https://nexus.invalid');
  if (!path.startsWith('/') || url.origin !== 'https://nexus.invalid' || url.pathname.startsWith('//')) {
    throw new TypeError('Expected an application path');
  }
  url.searchParams.delete('after');
  url.searchParams.set('account', String(scope));
  return url.pathname + url.search + url.hash;
}
