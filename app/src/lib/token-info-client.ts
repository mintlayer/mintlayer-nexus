/**
 * Batched token-info resolution for browser components.
 *
 * `node_get_tokens_info` does not preserve input order, and in `mintlayer-core`
 * 1.5+ returns `content.token_id` formatted as `HexifiedTokenId{0x<64hex>}`
 * even when queried with a bech32m token id (`mmltk1…` / `tmltk1…`). We decode
 * both representations to the canonical 32-byte hex key so results always align
 * with the caller's requested IDs.
 */

import { convertbits, decode } from '@/lib/bech32';
import { rpc } from '@/lib/client-rpc';
import type { TokenInfo } from '@/lib/wallet-rpc';

/** Chunk size: keeps each RPC payload modest regardless of list size. */
export const TOKEN_INFO_CHUNK_SIZE = 50;

const HEXIFIED_TOKEN_ID_RE = /^HexifiedTokenId\{0x([0-9a-fA-F]{64})\}$/;

function tokenIdOf(info: TokenInfo | null): string | null {
  if (info === null) return null;
  const content = (info as { content?: { token_id?: unknown } }).content;
  return typeof content?.token_id === 'string' ? content.token_id : null;
}

/** Extracts canonical lowercase 64-char hex from either `HexifiedTokenId{0x…}` or bech32m `mmltk1…`/`tmltk1…`. */
export function canonicalTokenHex(id: string): string | null {
  const hexMatch = HEXIFIED_TOKEN_ID_RE.exec(id.trim());
  if (hexMatch) return hexMatch[1].toLowerCase();
  try {
    const { words } = decode(id.trim(), 'bech32m');
    const bytes = convertbits(words, 5, 8, false);
    if (bytes.length !== 32) return null;
    return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/**
 * Resolves many token ids in batched calls.
 * Returns a Map with an entry for every requested id (null when the
 * chain answered nothing for it or an individual chunk failed).
 */
export async function getTokensInfoByIds(
  ids: string[],
): Promise<Map<string, TokenInfo | null>> {
  const out = new Map<string, TokenInfo | null>();
  for (const id of ids) out.set(id, null);

  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += TOKEN_INFO_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + TOKEN_INFO_CHUNK_SIZE);
    try {
      const infos = await rpc<(TokenInfo | null)[]>('node_get_tokens_info', {
        token_ids: chunk,
      });
      // Order is not preserved - index answers by literal id AND canonical 32-byte hex.
      const byId = new Map<string, TokenInfo | null>();
      for (const info of infos ?? []) {
        const tid = tokenIdOf(info);
        if (tid !== null) {
          byId.set(tid, info);
          const hex = canonicalTokenHex(tid);
          if (hex !== null) byId.set(`hex:${hex}`, info);
        }
      }
      for (const id of chunk) {
        if (byId.has(id)) {
          out.set(id, byId.get(id) ?? null);
        } else {
          const hex = canonicalTokenHex(id);
          if (hex !== null && byId.has(`hex:${hex}`)) {
            out.set(id, byId.get(`hex:${hex}`) ?? null);
          }
        }
      }
    } catch {
      // Chunk failed - remaining ids stay null; other chunks still resolve.
    }
  }
  return out;
}
