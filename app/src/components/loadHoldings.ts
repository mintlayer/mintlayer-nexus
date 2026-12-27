import type { AccountContext } from '@/lib/accounts';
import { readBalances, tokenMetadata } from '@/lib/portfolio';
import { canonicalTokenHex, TOKEN_INFO_CHUNK_SIZE } from '@/lib/token-info-client';
import { getTokensInfo, type TokenInfo } from '@/lib/wallet-rpc';

export async function readHoldingMetadata(ids: string[]) {
  const metadata = new Map<string, TokenInfo>();
  for (let start = 0; start < ids.length; start += TOKEN_INFO_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + TOKEN_INFO_CHUNK_SIZE);
    const results = await getTokensInfo(chunk).catch(() => []);
    if (!Array.isArray(results)) continue;
    // Core 1.5 can answer a bech32m query with a HexifiedTokenId. Normalize
    // that representation before tokenMetadata rejects duplicate identities.
    const normalized = results.map(info => {
      const id = info?.content?.token_id;
      if (!info || typeof id !== 'string' || !id.startsWith('HexifiedTokenId{')) return info;
      const hex = canonicalTokenHex(id);
      const matches = hex && chunk.filter(requested => canonicalTokenHex(requested) === hex);
      if (!matches || matches.length !== 1) return null;
      return { ...info, content: { ...info.content, token_id: matches[0] } } as TokenInfo;
    });
    for (const [id, info] of tokenMetadata(chunk, normalized)) metadata.set(id, info);
  }
  return metadata;
}

export async function loadHoldings(context: AccountContext) {
  const { total, rows } = await readBalances(context, 'Unlocked');
  if (!total) return null;
  const ids = Object.keys(total.tokens).filter(id => BigInt(total.tokens[id].atoms) > 0n);
  const metadata = await readHoldingMetadata(ids);
  return [null, ...ids].map(id => ({
    id,
    info: id === null ? undefined : metadata.get(id),
    total: (id === null ? total.coins : total.tokens[id]).decimal,
    sources: rows.flatMap(({ account, value }) => {
      const amount = id === null ? value.coins : value.tokens[id];
      return amount && (id === null || BigInt(amount.atoms) > 0n) ? [{ account, decimal: amount.decimal }] : [];
    }),
  }));
}
