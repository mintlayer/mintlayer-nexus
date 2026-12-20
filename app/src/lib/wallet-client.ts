// The rendered document owns this snapshot. Never replace it with a fresh
// wallet_info read at submit time: another tab might have switched wallets.
export function issuedTokensKey(): string | null {
  const page = typeof document === 'undefined' ? undefined : document.body?.dataset;
  return page?.walletId && page.network ? `ml_issued_tokens:${page.network}:${page.walletId}` : null;
}

export function walletHeaders(): Record<string, string> {
  const id = typeof document !== 'undefined' && document.body?.dataset.walletId;
  return id ? { 'X-Nexus-Wallet': id } : {};
}
