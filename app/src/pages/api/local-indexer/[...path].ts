import type { APIRoute } from 'astro';
import { indexerBaseUrl } from '@/lib/indexer';
import { json } from '@/lib/api-utils';
import { getTokensInfo } from '@/lib/wallet-rpc';

const TOKEN_LOOKUP_RE = /^token\/([A-Za-z0-9]{10,120})$/;

/**
 * Fallback for `GET /api/local-indexer/token/<token_id>` directly from the local
 * `node-daemon` LMDB chainstate (via `wallet-rpc-daemon`'s `node_get_tokens_info`),
 * so Bridge / Wallet token metadata & IPFS icon pointers resolve 100% locally even
 * when the optional PostgreSQL indexer is turned OFF or still syncing.
 */
async function tryLocalNodeTokenLookup(rawPath: string): Promise<Response | null> {
  const match = TOKEN_LOOKUP_RE.exec(rawPath);
  if (!match) return null;
  const tokenId = match[1];
  try {
    const infos = await getTokensInfo([tokenId]);
    const info = infos?.[0];
    if (!info) return null;
    if (info.type === 'FungibleToken') {
      return json(
        {
          token_ticker: { string: info.content.token_ticker.text ?? '' },
          number_of_decimals: info.content.number_of_decimals,
          metadata_uri: { string: info.content.metadata_uri.text ?? '' },
        },
        200,
      );
    }
    if (info.type === 'NonFungibleToken') {
      return json(
        {
          icon_uri: { string: info.content.metadata.icon_uri?.text ?? '' },
          metadata_uri: { string: info.content.metadata.media_uri?.text ?? '' },
        },
        200,
      );
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Same-origin read-only proxy to the local Mintlayer `api-web-server` (`/api/v2/...`).
 *
 * Used by client-side components in Desktop full-node mode so browser fetches
 * stay strictly local (`127.0.0.1` via this SSR server) and never contact
 * `https://api-server.mintlayer.org`.
 */
export const GET: APIRoute = async ({ params, request }) => {
  const rawPath = (params.path ?? '').trim();
  if (
    !rawPath ||
    rawPath.includes('..') ||
    rawPath.includes('\\') ||
    rawPath.includes('?') ||
    rawPath.includes('#') ||
    rawPath.startsWith('/') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)
  ) {
    return json({ error: 'Invalid indexer path' }, 400);
  }

  if (process.env.INDEXER_ENABLED !== 'true') {
    const nodeFallback = await tryLocalNodeTokenLookup(rawPath);
    if (nodeFallback) return nodeFallback;
    return json(
      { error: 'Local indexer is disabled. Enable the local indexer in Settings.' },
      503,
    );
  }

  const incomingUrl = new URL(request.url);
  const upstreamUrl = `${indexerBaseUrl()}/api/v2/${rawPath}${incomingUrl.search}`;

  try {
    const res = await fetch(upstreamUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (!res.ok) {
      const nodeFallback = await tryLocalNodeTokenLookup(rawPath);
      if (nodeFallback) return nodeFallback;
    }
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: {
        'Content-Type': res.headers.get('content-type') ?? 'application/json',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    const nodeFallback = await tryLocalNodeTokenLookup(rawPath);
    if (nodeFallback) return nodeFallback;
    return json({ error: 'Local indexer is unreachable' }, 502);
  }
};
