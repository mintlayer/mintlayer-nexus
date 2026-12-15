/**
 * GET /api/explorer-tokens - verified token list from the Mintlayer
 * explorer's token API.
 *
 * Proxied server-side on purpose: the explorer hosts stay out of the
 * browser CSP connect-src allowlist, the visitor's IP never reaches the
 * explorer, and the response is validated once here instead of in every
 * client. Only the fixed hosts below are fetchable - no user-supplied
 * URLs, so this is not an open proxy.
 *
 * The staging builds predate the `verified` query param (it returns the
 * JSON literal `null` there), so the route always fetches the two supply
 * filters and keeps only rows with `verified === true` - identical
 * behavior on old and new explorer builds. Results are cached briefly
 * in-memory to respect the explorer's polling etiquette (≤1 req/10s).
 *
 * Row note: `circulatingSupply` is a display string (custody-adjusted) -
 * it is passed through untouched, never parsed.
 */

import type { APIRoute } from 'astro';
import { json } from '@/lib/api-utils';

/** Per-fetch budget; two fetches per refresh, worst case 2× this. */
const UPSTREAM_TIMEOUT_MS = 12_000;
/** ~7k rows of headroom - larger answers are refused, not truncated. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Explorer etiquette: don't poll harder than ~1 req/10s. */
const CACHE_TTL_MS = 60_000;
/** Bound for a single category string. */
const MAX_CATEGORY_LENGTH = 32;

const HOSTS: Record<string, string> = {
  mainnet: 'https://explorer.mintlayer.org',
  testnet: 'https://lovelace.explorer.mintlayer.org',
};

export function explorerTokensBase(network?: string): string | null {
  const override = process.env.EXPLORER_TOKENS_API_BASE;
  if (override !== undefined && override !== '') {
    const trimmed = override.replace(/\/+$/, '');
    return /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/.test(trimmed) ? trimmed : null;
  }
  const host = HOSTS[(network ?? 'mainnet').toLowerCase()] ?? HOSTS['mainnet'];
  return host ?? null;
}

export interface ExplorerTokenRow {
  tokenId: string;
  ticker: string;
  displayName: string | null;
  logoUrl: string | null;
  categories: string[];
  circulatingSupply: string;
  decimals: number;
}

function sanitizeExplorerLogoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  // Explorer-hosted IPFS media paths map directly onto our own /ipfs/ proxy
  if (trimmed.startsWith('/api/ipfs-media/')) {
    const cidPath = trimmed.slice('/api/ipfs-media/'.length);
    if (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(cidPath) && !cidPath.includes('..')) {
      return `/ipfs/${cidPath}`;
    }
    return null;
  }
  if (/^https:\/\/[a-z0-9.-]+/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/** Validates one raw API row; null when anything is off (fail closed). */
function asRow(raw: unknown): ExplorerTokenRow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id.length === 0 || r.id.length > 128) return null;
  if (r.verified !== true) return null;
  const ticker =
    typeof r.ticker === 'string' && r.ticker.length > 0
      ? r.ticker.slice(0, 12)
      : r.id.slice(0, 4).toUpperCase();
  const displayName =
    typeof r.displayName === 'string' && r.displayName.length > 0
      ? r.displayName.slice(0, 120)
      : null;
  const logoUrl = sanitizeExplorerLogoUrl(r.logoUrl);
  const categories = Array.isArray(r.categories)
    ? r.categories
        .filter((c): c is string => typeof c === 'string' && c.length > 0)
        .slice(0, 8)
        .map((c) => c.slice(0, MAX_CATEGORY_LENGTH))
    : [];
  const circulatingSupply = typeof r.circulatingSupply === 'string' ? r.circulatingSupply : '0';
  const decimals =
    typeof r.decimals === 'number' && Number.isInteger(r.decimals) && r.decimals >= 0 && r.decimals <= 36
      ? r.decimals
      : 0;
  return { tokenId: r.id, ticker, displayName, logoUrl, categories, circulatingSupply, decimals };
}

/** Reads the body with a hard byte cap; null when the cap is exceeded. */
async function readCapped(res: Response, cap: number): Promise<string | null> {
  if (res.body === null) return null;
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > cap) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    return null;
  }
  return text;
}

type FetchOutcome =
  | { kind: 'ok'; rows: ExplorerTokenRow[] }
  | { kind: 'legacy_null' }
  | { kind: 'err' };

/** Fetches a `/api/tokens-search` query; distinguishes legacy literal `null` from hard failures. */
async function fetchTokensQuery(base: string, query: string): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${base}/api/tokens-search?${query}`, {
      signal: controller.signal,
      redirect: 'error',
      headers: { accept: 'application/json' },
    });
  } catch {
    clearTimeout(timer);
    return { kind: 'err' };
  }

  if (res.status !== 200) {
    clearTimeout(timer);
    return { kind: 'err' };
  }
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
  if (contentType !== 'application/json') {
    clearTimeout(timer);
    return { kind: 'err' };
  }
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    clearTimeout(timer);
    return { kind: 'err' };
  }

  let text: string | null;
  try {
    text = await readCapped(res, MAX_RESPONSE_BYTES);
  } finally {
    clearTimeout(timer);
  }
  if (text === null) return { kind: 'err' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { kind: 'err' };
  }
  if (parsed === null) return { kind: 'legacy_null' };
  if (!Array.isArray(parsed)) return { kind: 'err' };
  return {
    kind: 'ok',
    rows: parsed.map(asRow).filter((row): row is ExplorerTokenRow => row !== null),
  };
}

let cache: { at: number; rows: ExplorerTokenRow[] } | null = null;
let inFlight: Promise<ExplorerTokenRow[] | null> | null = null;

/**
 * Fetches all verified tokens from the Explorer:
 *  1. Primary: `?verified=1` (1 request, covers Fixed + Lockable + Unlimited on explorer-neo).
 *  2. Legacy fallback: if an older mirror answers `?verified=1` with literal JSON `null`,
 *     fall back to merging `filter=Fixed` + `filter=Lockable`.
 */
async function fetchMergedRows(base: string): Promise<ExplorerTokenRow[] | null> {
  const direct = await fetchTokensQuery(base, 'verified=1');
  if (direct.kind === 'ok') {
    const byId = new Map<string, ExplorerTokenRow>();
    for (const row of direct.rows) byId.set(row.tokenId, row);
    return [...byId.values()];
  }
  if (direct.kind === 'err') return null;

  const [fixed, lockable] = await Promise.all([
    fetchTokensQuery(base, 'filter=Fixed'),
    fetchTokensQuery(base, 'filter=Lockable'),
  ]);
  if (fixed.kind !== 'ok' || lockable.kind !== 'ok') return null;
  const byId = new Map<string, ExplorerTokenRow>();
  for (const row of [...fixed.rows, ...lockable.rows]) byId.set(row.tokenId, row);
  return [...byId.values()];
}

/** Test hook: clears the module-level cache. */
export function clearExplorerTokensCache(): void {
  cache = null;
}

export const GET: APIRoute = async () => {
  const base = explorerTokensBase(process.env.NETWORK);
  if (base === null) {
    return json({ ok: false, error: 'Explorer token API is not configured' }, 500);
  }

  if (cache !== null && Date.now() - cache.at < CACHE_TTL_MS) {
    return json({ ok: true, tokens: cache.rows });
  }

  // Share one upstream refresh across concurrent requests (stampede
  // guard); the TTL is stamped after completion, not at fetch start.
  if (inFlight === null) {
    inFlight = fetchMergedRows(base).finally(() => {
      inFlight = null;
    });
  }
  const rows = await inFlight;
  if (rows === null) {
    return json({ ok: false, error: 'Token list is unavailable' }, 502);
  }

  cache = { at: Date.now(), rows };
  return json({ ok: true, tokens: rows });
};
