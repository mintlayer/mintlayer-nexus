/**
 * GET /api/chain-tip
 *
 * Fetches the current chain tip from the Mintlayer public API.
 * Selects the mainnet or testnet endpoint based on the NETWORK env var.
 * Proxying server-side avoids CORS issues in the browser.
 */

import type { APIRoute } from 'astro';
import { isDesktopRuntime } from '@/lib/paths';

const TIP_URLS: Record<string, string> = {
  mainnet: 'https://api-server.mintlayer.org/api/v2/chain/tip',
  testnet: 'https://api-server-lovelace.mintlayer.org/api/v2/chain/tip',
};

export const GET: APIRoute = async () => {
  // Desktop sovereignty: a full node must never rely on external public APIs.
  // Query only the local embedded indexer if enabled; otherwise return 404
  // (consumers fall back cleanly to displaying local block height).
  if (isDesktopRuntime()) {
    if (process.env.INDEXER_ENABLED !== 'true' || !process.env.INDEXER_URL) {
      return new Response(JSON.stringify({ error: 'local indexer not enabled' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const localTipUrl = `${process.env.INDEXER_URL.replace(/\/+$/, '')}/api/v2/chain/tip`;
    try {
      const res = await fetch(localTipUrl, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) {
        return new Response(JSON.stringify({ error: `Local indexer returned ${res.status}` }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const data = (await res.json()) as { block_height: number; block_id: string };
      return new Response(JSON.stringify({ height: data.block_height, id: data.block_id }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err) }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  const network = (process.env.NETWORK ?? 'mainnet').toLowerCase();
  const url = TIP_URLS[network];

  // regtest/signet have no public indexer: silently substituting the
  // mainnet tip made dev deployments show a permanently wrong
  // "behind/syncing" verdict. The consumers ignore responses without a
  // numeric height, so an explicit no-indexer status is a clean degraded
  // state there.
  if (!url) {
    return new Response(JSON.stringify({ error: `no public indexer for network "${network}"` }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      return new Response(JSON.stringify({ error: `Chain API returned ${res.status}` }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const data = await res.json() as { block_height: number; block_id: string };
    return new Response(JSON.stringify({ height: data.block_height, id: data.block_id }), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};
