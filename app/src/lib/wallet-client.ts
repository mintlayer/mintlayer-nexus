// The rendered document owns this snapshot. Never replace it with a fresh
// wallet_info read at submit time: another tab might have switched wallets.
function walletTokensKey(): string | null {
  const page = typeof document === 'undefined' ? undefined : document.body?.dataset;
  return page?.walletId && page.network ? `ml_issued_tokens:${page.network}:${page.walletId}` : null;
}

export function issuedTokensKey(account: number): string | null {
  const key = walletTokensKey();
  return key && Number.isInteger(account) && account >= 0 && account < 2 ** 31 ? `${key}:${account}` : null;
}

export function readIssuedTokens(account: number): string {
  const key = issuedTokensKey(account);
  if (!key) return '[]';
  // Before account selection, only account zero could issue. Once a scoped
  // list exists (even an empty one), never resurrect its old entries.
  return localStorage.getItem(key) ?? (account === 0 ? localStorage.getItem(walletTokensKey()!) : null) ?? '[]';
}

export function walletHeaders(account?: unknown): Record<string, string> {
  const page = typeof document === 'undefined' ? undefined : document.body?.dataset;
  if (!page?.walletId) return {};
  const headers: Record<string, string> = { 'X-Nexus-Wallet': page.walletId };
  if (page.network) headers['X-Nexus-Network'] = page.network;
  if (typeof account === 'number' && Number.isSafeInteger(account) && account >= 0) {
    headers['X-Nexus-Account'] = String(account);
  }
  return headers;
}
