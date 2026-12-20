import { LOGIN_BODY_LIMIT, readFormWithinLimit } from './api-utils';
import { WalletBusy, selectedWallet, withDisplayedWallet, withWalletLifecycle } from './wallet-selection';

// Capture before rendering wallet-dependent data, not when a user submits a
// potentially old form. Do not query the daemon to fill in a missing binding.
export function renderedWalletId(): string {
  try { return selectedWallet().id ?? ''; } catch { return ''; }
}

export function walletReturnPath(url: URL, target = url.pathname) {
  const wallet = url.searchParams.get('wallet');
  if (target.replace(/\/+$/, '') === '/management/transactions' && wallet !== null) {
    return `${target}?wallet=${encodeURIComponent(wallet)}`;
  }
  const failed = url.searchParams.get('switchFailed');
  return (target === '/' || target === '/setup') && (failed === 'mainnet' || failed === 'testnet')
    ? `${target}?switchFailed=${failed}` : target;
}

const walletPages = new Set(['/staking', '/trading', '/token-management', '/management/addresses', '/management/utxos', '/management/transactions']);
const writes = new Set([
  '/api/ipfs-upload',
  '/api/stake-trade', '/api/token-manage', '/api/transaction-abandon',
  '/api/bridge/ml-intent-tx', '/api/bitcoin/link-seed',
]);
const management = new Set(['/management/wallet', '/management/addresses', '/management/utxos', '/management/settings']);

type Probe = {
  walletInfo(): Promise<{ wallet_id: string }>;
  isWalletNotOpenError(error: unknown): boolean;
};

export async function withWalletRequest(request: Request, probe: Probe, next: () => Promise<Response>, pageId?: string) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  // Astro next accepts an optional rewrite target; never pass the lease's
  // selected-file argument through to it.
  const dispatch = () => next();
  if (request.method === 'GET' && walletPages.has(path)) {
    const id = pageId ?? renderedWalletId();
    const historyId = path === '/management/transactions' ? url.searchParams.get('wallet') : null;
    if (!id && historyId === null) return new Response(null, { status: 302, headers: { Location: '/' } });
    if (historyId !== null && historyId !== id) {
      return new Response('This transaction history belongs to another wallet. Reopen the original wallet before checking the payment.', { status: 409 });
    }
    let closed = false;
    const response = await withDisplayedWallet(id, async () => {
      try { return await probe.walletInfo(); } catch (error) {
        closed = probe.isWalletNotOpenError(error);
        throw error;
      }
    }, dispatch, true);
    if (closed && historyId === null) return new Response(null, { status: 302, headers: { Location: '/' } });
    if (response.status === 409) return new Response('Wallet changed or unavailable. Return to the dashboard and verify the wallet before continuing.', { status: 409 });
    return response;
  }
  if ((request.method === 'POST' && writes.has(path)) || (request.method === 'GET' && path === '/api/scan-issued-tokens')) {
    return withDisplayedWallet(request.headers.get('X-Nexus-Wallet'), probe.walletInfo, dispatch, request.method === 'GET');
  }
  if (request.method !== 'POST') return next();
  if (!management.has(path)) return next();
  const form = await readFormWithinLimit(request.clone(), LOGIN_BODY_LIMIT);
  if (!form) return new Response('Invalid wallet form.', { status: 400 });
  if (path === '/management/settings' && form.get('section') !== 'telegram_approve') return next();
  const action = form.get('action');
  const expected = form.get('wallet_id');
  const conflict = () => new Response('Wallet changed or unavailable. Return to Settings and verify the wallet before trying again.', { status: 409 });
  if (path === '/management/wallet') {
    if (action === 'toggle_advanced') return next();
    // Closing a known daemon wallet must remain possible when a prior switch
    // is unresolved. Reopen/recovery may also start from a closed daemon.
    if (action === 'close_wallet' || action === 'reopen_wallet' || (action === 'import_seed' && form.has('closed'))) {
      try {
        return await withWalletLifecycle(async () => {
          let active: string | null;
          try { active = (await probe.walletInfo()).wallet_id; } catch (error) {
            if (!probe.isWalletNotOpenError(error)) return conflict();
            active = null;
          }
          if (action === 'close_wallet' ? !active || active !== expected : active !== null || expected !== renderedWalletId()) return conflict();
          return next();
        });
      } catch (error) {
        if (!(error instanceof WalletBusy)) throw error;
        return conflict();
      }
    }
  }
  return withDisplayedWallet(expected, probe.walletInfo, dispatch);
}
