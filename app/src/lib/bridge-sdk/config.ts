/**
 * bridge-sdk - API layer for the Mintlayer bridge.
 *
 * All bridge/ml-api network access lives here. UI components never call
 * fetch directly; they consume this SDK so endpoints, URLs, and error
 * handling stay in one testable place.
 *
 * Ported from bridge-frontend/src/bridge-sdk, adapted for Astro:
 * PUBLIC_* env vars are read via import.meta.env instead of process.env.
 */

export const DEFAULT_BRIDGE_API_URL = 'https://api.bridge.mintlayer.org/api/v1/';
export const DEFAULT_MINTLAYER_API_URL =
  'https://api-server.mintlayer.org/api/v2/';

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

export const getBridgeApiUrl = (): string =>
  env.PUBLIC_BRIDGE_API_URL ?? DEFAULT_BRIDGE_API_URL;

export const getMintlayerApiUrl = (): string => {
  if (env.PUBLIC_MINTLAYER_API_URL) return env.PUBLIC_MINTLAYER_API_URL;
  // Sovereignty guard: in desktop full-node mode, never contact the public
  // api-server.mintlayer.org endpoint - route browser calls through the
  // same-origin local indexer proxy and SSR calls directly to INDEXER_URL.
  if (typeof document !== 'undefined' && document.body?.dataset?.runtime === 'desktop') {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:4321';
    return `${origin}/api/local-indexer/`;
  }
  if (typeof process !== 'undefined' && process.env?.ML_RUNTIME === 'desktop') {
    const localBase = (process.env.INDEXER_URL?.trim() || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    return `${localBase}/api/v2/`;
  }
  return DEFAULT_MINTLAYER_API_URL;
};

/**
 * Server-side bridge API URL. Astro API routes run in Node, where
 * process.env takes precedence over the public (build-time) var - lets an
 * operator point server-side bridge calls at an internal mirror without
 * rebuilding, while the browser keeps using the public URL.
 */
export const getServerBridgeApiUrl = (): string =>
  process.env.BRIDGE_API_URL?.trim() ||
  env.PUBLIC_BRIDGE_API_URL ||
  DEFAULT_BRIDGE_API_URL;

/** Optional CoinGecko demo key for USD price lookups (display only). */
export const getCoingeckoApiKey = (): string =>
  env.PUBLIC_COINGECKO_API_KEY ?? '';
