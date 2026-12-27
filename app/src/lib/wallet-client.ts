// The rendered document owns this snapshot. Never replace it with a fresh
// wallet_info read at submit time: another tab might have switched wallets.
export function issuedTokensKey(): string | null {
  const page = typeof document === 'undefined' ? undefined : document.body?.dataset;
  return page?.walletId && page.network ? `ml_issued_tokens:${page.network}:${page.walletId}` : null;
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
