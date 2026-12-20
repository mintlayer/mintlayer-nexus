/**
 * BTC wallet client - server-side only.
 *
 * Talks to the BDK wallet sidecar (optional Docker Compose profile "bitcoin"),
 * which holds the BTC keys and uses bitcoind for chain data + broadcast.
 *
 * Compose uses BITCOIN_WALLET_SOCKET. Desktop uses an explicit loopback
 * BITCOIN_WALLET_URL; socket failures never fall back to network requests.
 * All amounts are satoshi strings - never floats.
 */

import { request as httpRequest } from 'node:http';
import { isDesktopRuntime } from '@/lib/paths';

const BITCOIN_WALLET_URL =
  process.env.BITCOIN_WALLET_URL ?? 'http://127.0.0.1:8080';

const BITCOIN_WALLET_USERNAME =
  process.env.BITCOIN_WALLET_USERNAME ?? '';

const BITCOIN_WALLET_PASSWORD =
  process.env.BITCOIN_WALLET_PASSWORD ?? '';

export const BITCOIN_START_CMD = 'docker compose --profile bitcoin up -d';

/**
 * Block explorer base URL for tx/address links.
 *
 * Resolution order:
 *  1. BITCOIN_EXPLORER_URL env override (used verbatim for all networks)
 *  2. public mempool.space for mainnet/testnet/signet
 *  3. the self-hosted btc-rpc-explorer sidecar for regtest (no public
 *     explorer exists; the compose profile publishes it on localhost:3002)
 */
export function getBitcoinExplorerUrl(): string | null {
  const override = process.env.BITCOIN_EXPLORER_URL?.trim();
  if (override) return override.replace(/\/+$/, '');
  const network = (process.env.BITCOIN_NETWORK || process.env.NETWORK || 'mainnet').toLowerCase();
  switch (network) {
    case 'testnet': return 'https://mempool.space/testnet';
    case 'signet': return 'https://mempool.space/signet';
    case 'regtest': return 'http://localhost:3002';
    case 'mainnet': return 'https://mempool.space';
    default: return null;
  }
}

/** Feature flag: the bitcoin profile was enabled at init/deploy time. */
export function isBitcoinEnabled(): boolean {
  return process.env.BITCOIN_ENABLED === 'true';
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface BitcoinBalance {
  confirmed: string;
  trustedPending: string;
  untrustedPending: string;
  immature: string;
  total?: string;
}

export interface BitcoinNodeInfo {
  reachable: boolean;
  blocks: number;
  headers: number;
  synced: boolean;
  initialBlockDownload: boolean;
  /** True when the node discards old blocks - full-history restores are impossible. */
  pruned: boolean;
  /** First available block on a pruned node; null on a full node. */
  pruneHeight: number | null;
  txIndex: boolean | null;
}

export interface BitcoinStatus {
  ok: boolean;
  network: 'mainnet' | 'testnet' | 'regtest' | 'signet' | 'unknown';
  walletExists: boolean;
  walletLoaded: boolean;
  node: BitcoinNodeInfo;
  balance: BitcoinBalance | null;
  /** True while a background scan is running (create/boot/manual). */
  syncing?: boolean;
  /** Human-readable failure from the most recent sync attempt. */
  lastSyncError?: string | null;
  /** Why the persisted wallet is not loaded (network mismatch, corrupt db). */
  loadError?: string | null;
}

export interface BitcoinTransaction {
  txid: string;
  received: string;
  sent: string;
  fee: string | null;
  confirmed: boolean;
  height: number | null;
  timestamp: number | null;
}

export interface BitcoinCreateResult {
  ok: boolean;
  created: boolean;
  network: string;
  /** Only present on creation - the sidecar never returns it again. */
  mnemonic?: string;
}

// ── Sidecar error ─────────────────────────────────────────────────────────────

export class BitcoinWalletError extends Error {
  readonly status: number;
  constructor(message: string, status: number, readonly txid?: string, readonly syncing = false) {
    super(message);
    this.name = 'BitcoinWalletError';
    this.status = status;
  }
}

// ── Internal fetch helper ─────────────────────────────────────────────────────

function sanitizeSidecarError(message: string): string {
  if (!isDesktopRuntime()) return message;
  return message.replace(
    /Switch to a full node \(BITCOIN_PRUNE=0,\s*BITCOIN_TXINDEX=1(?:,\s*then resync)?\)(?:\s+and\s+resync)?/gi,
    'Switch your local Bitcoin node to Full Archival mode (~700 GB) in Settings → Optional services and let it sync',
  );
}

/** Compose shares a dedicated socket volume, not the wallet data directory.
 * Never retry a failed socket request on the network. */
function requestSocket(socketPath: string, path: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
    const request = httpRequest({ socketPath, path, method: init.method ?? 'GET',
      headers, signal: init.signal ?? undefined }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) response.destroy(new Error('Oversized wallet response'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => {
        const status = response.statusCode ?? 502;
        if (status < 200 || status >= 600 || [204, 205, 304].includes(status)) {
          reject(new Error('Invalid wallet response'));
          return;
        }
        resolve(new Response(new Uint8Array(Buffer.concat(chunks)), { status }));
      });
    });
    request.once('error', reject);
    request.end(init.body ?? undefined);
  });
}

async function sidecarRequest<T>(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = 10_000, ...rest } = init;
  const auth = Buffer.from(`${BITCOIN_WALLET_USERNAME}:${BITCOIN_WALLET_PASSWORD}`).toString('base64');
  let res: Response;
  try {
    const options = { ...rest, headers: { Authorization: `Basic ${auth}`, ...(rest.headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs) };
    const socket = process.env.BITCOIN_WALLET_SOCKET;
    res = socket ? await requestSocket(socket, path, options) : await fetch(`${BITCOIN_WALLET_URL}${path}`, options);
  } catch (err) {
    console.error('[bitcoin-wallet] sidecar request failed:', path, err);
    // A timeout on /send is NOT the same as "unreachable": the request may
    // have reached the sidecar and broadcast before we gave up. Callers must
    // be able to distinguish the two so the UI can warn about double-send.
    const timedOut = ['TimeoutError', 'AbortError'].includes((err as Error).name);
    throw new BitcoinWalletError(
      timedOut
        ? 'BTC wallet service timed out - the operation may or may not have completed'
        : isDesktopRuntime()
          ? 'BTC wallet service unreachable (check that Local Bitcoin Node & Wallet is ON in Settings)'
          : 'BTC wallet service unreachable (is the bitcoin profile running?)',
      timedOut ? 504 : 503,
    );
  }
  const body = (await res.json().catch(() => null)) as
    | { ok?: boolean; error?: string; [key: string]: unknown }
    | null;
  if (!res.ok || !body || body.ok === false) {
    throw new BitcoinWalletError(
      sanitizeSidecarError(body?.error ?? `BTC wallet error ${res.status}`),
      res.ok && !body ? 502 : res.status,
      typeof body?.txid === 'string' && /^[a-f0-9]{64}$/i.test(body.txid) ? body.txid : undefined,
      res.status === 503 && body?.syncing === true,
    );
  }
  return body as T;
}

// ── Wallet lifecycle ──────────────────────────────────────────────────────────

/** Create the BTC wallet (generated seed, or restore from the given mnemonic). */
export function createBitcoinWallet(
  seed?: string,
  scanFrom?: number,
): Promise<BitcoinCreateResult> {
  return sidecarRequest('/wallet', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // scan_from narrows the sync horizon for brand-new seeds; absent →
    // the sidecar defaults restores to a full scan from block 0.
    body: JSON.stringify({ seed: seed ?? null, scan_from: scanFrom ?? null }),
  });
}

/**
 * Create the BTC wallet from a seed, retrying transient sidecar
 * unavailability. The wrapper maps fetch failures to 503; 502/504 from any
 * intermediary are equally transient. Retrying is safe even when attempt 1
 * actually succeeded server-side (lost response): the sidecar then answers
 * 409 "wallet already exists", which is deterministic and never retried.
 * 4xx errors (invalid seed, already exists) are never retried.
 */
export async function createBitcoinWalletFromSeedWithRetry(
  seed: string,
  opts: { attempts?: number; delayMs?: number; scanFrom?: number } = {},
): Promise<BitcoinCreateResult> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const delayMs = opts.delayMs ?? 3_000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await createBitcoinWallet(seed, opts.scanFrom);
    } catch (err) {
      lastErr = err;
      const retryable =
        err instanceof BitcoinWalletError && [502, 503, 504].includes(err.status);
      if (!retryable || attempt === attempts) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

// ── Status / sync ─────────────────────────────────────────────────────────────

/** Node + wallet overview: reachability, sync state, balances. */
export function getBitcoinStatus(options: { timeoutMs?: number } = {}): Promise<BitcoinStatus> {
  return sidecarRequest<BitcoinStatus>('/status', options);
}

/** Ask the sidecar to sync the wallet against bitcoind (async on its side). */
export function triggerBitcoinSync(): Promise<{ ok: boolean; syncStarted: boolean }> {
  return sidecarRequest('/sync', { method: 'POST', timeoutMs: 30_000 });
}

// ── Balance / addresses ───────────────────────────────────────────────────────

/** Confirmed + pending balances in satoshis (strings). */
export function getBitcoinBalance(): Promise<BitcoinBalance> {
  return sidecarRequest<BitcoinBalance & { ok: boolean }>('/balance');
}

/** Derive a fresh receive address. */
export function newBitcoinAddress(): Promise<{ ok: boolean; address: string }> {
  return sidecarRequest('/address/new', { method: 'POST' });
}

/** Last unused receive address (for the Receive view). */
export function currentBitcoinAddress(): Promise<{ ok: boolean; address: string }> {
  return sidecarRequest('/address/current');
}

// ── Transactions ──────────────────────────────────────────────────────────────

/** Wallet transaction history, newest first. */
export function listBitcoinTransactions(limit = 50): Promise<{ ok: boolean; transactions: BitcoinTransaction[] }> {
  return sidecarRequest(`/txs?limit=${encodeURIComponent(limit)}`);
}

export interface BitcoinSendRequest {
  address: string;
  /** BTC amount as a decimal string (max 8 decimals). */
  amountBtc: string;
  /** Optional fee rate in sat/vB. */
  feeRateSatVb?: number;
}

/** Build, sign and broadcast a transaction; resolves with the txid. */
export function sendBitcoin(req: BitcoinSendRequest): Promise<{ ok: boolean; txid: string }> {
  return sidecarRequest('/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      address: req.address,
      amount_btc: req.amountBtc,
      fee_rate_sat_vb: req.feeRateSatVb,
    }),
    timeoutMs: 60_000,
  });
}

/** Fee estimates in sat/vB by confirmation target (1, 3, 6, 12, 25). */
export function getBitcoinFeeEstimate(): Promise<{ ok: boolean; satPerVb: Record<string, number> }> {
  return sidecarRequest('/fee-estimate', { timeoutMs: 30_000 });
}
