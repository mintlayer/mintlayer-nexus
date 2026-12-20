/**
 * POST /api/wallet-open
 * Attempts to open the selected wallet (no password).
 * Returns { ok, status } where status is one of:
 *   'opened'         - wallet opened successfully
 *   'needs_password' - wallet file exists but is encrypted
 *   'not_found'      - wallet file does not exist
 *   'already_open'   - wallet was already open (treated as success)
 *   'error'          - unexpected failure (message included)
 */

import type { APIRoute } from 'astro';
import {
  ensureWalletOpen,
  isWalletNotOpenError,
  isWalletRpcTimeoutError,
  walletInfo,
  WalletRpcError,
} from '@/lib/wallet-rpc';
import { json } from '@/lib/api-utils';
import { confirmOpenedWallet, SelectionRequired, selectedWallet, verifySelectedWallet, withWalletLifecycle } from '@/lib/wallet-selection';

/** Redaction parity with /api/rpc: transport-band codes (-32000/-32001) and
 * HTTP-status errors carry the daemon URL / internal details, so they become
 * the generic unavailable copy instead of being forwarded to the browser. */
function browserSafeOpenError(err: unknown): string {
  if (err instanceof SelectionRequired) return err.message;
  const code = err instanceof WalletRpcError ? err.code : undefined;
  const forwardable =
    err instanceof WalletRpcError &&
    typeof code === 'number' &&
    code !== -32000 && code !== -32001 && code < 0 &&
    (code === -1 || (code >= -32700 && code <= -32002));
  return forwardable
    ? (err as WalletRpcError).message
    : 'The wallet service is unavailable. Check that all services are running.';
}

export const POST: APIRoute = async () => {
  // Fast probe (4s): when wallet-rpc-daemon is in the middle of a multi-minute
  // catch-up scan across hundreds of thousands of blocks, its single worker
  // queues RPC calls behind `wallet_controller::sync`. Detecting the timeout
  // quickly lets the dashboard show a live "Syncing wallet blocks…" state
  // instead of hanging 30s on "Opening wallet…".
  try {
    await withWalletLifecycle(async () => {
      const wallet = selectedWallet();
      const info = await walletInfo({ timeoutMs: 4_000 });
      await verifySelectedWallet(wallet.id, async () => info);
    });
    console.log('[wallet] wallet already open');
    return json({ ok: true, status: 'already_open' });
  } catch (alreadyErr) {
    if (isWalletRpcTimeoutError(alreadyErr)) {
      return json({
        ok: false,
        status: 'syncing',
        message: 'Wallet is scanning historical blocks to catch up with the local node…',
      });
    }
    if (!isWalletNotOpenError(alreadyErr)) {
      // Daemon unreachable or some other hard error - log the detail, give
      // the browser the redacted copy (never the raw daemon URL).
      console.error('[wallet] wallet-open pre-check failed:', (alreadyErr as Error).message);
      return json({ ok: false, status: 'error', message: browserSafeOpenError(alreadyErr) });
    }
    // "No wallet opened" - proceed to open
    console.log('[wallet] no wallet open, attempting auto-open...');
  }

  const result = await withWalletLifecycle(async () => {
    const wallet = selectedWallet();
    const opened = await ensureWalletOpen(wallet.rpc);
    if (opened.status === 'ok') await confirmOpenedWallet(wallet.id, walletInfo);
    return opened;
  }).catch((error: Error) => ({ status: 'error' as const, error }));
  if (result.status === 'ok') {
    return json({ ok: true, status: 'opened' });
  }
  if (result.status === 'needs_password') {
    return json({ ok: false, status: 'needs_password' });
  }
  if (result.status === 'not_found') {
    return json({ ok: false, status: 'not_found' });
  }
  if (isWalletRpcTimeoutError(result.error)) {
    return json({
      ok: false,
      status: 'syncing',
      message: 'Wallet opened and is scanning historical blocks to catch up with the local node…',
    });
  }
  return json({ ok: false, status: 'error', message: browserSafeOpenError(result.error) });
};
