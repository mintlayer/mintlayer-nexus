import { LOGIN_BODY_LIMIT, readFormWithinLimit } from './api-utils';
import { WalletBusy, selectedWallet, walletNetwork, withDisplayedWallet, withWalletLifecycle } from './wallet-selection';
import { AccountUnavailable, accountContext, accountTarget, requestAccount } from './accounts';

// Capture before rendering wallet-dependent data, not when a user submits a
// potentially old form. Do not query the daemon to fill in a missing binding.
export function renderedWalletId(): string {
  try { return selectedWallet().id ?? ''; } catch { return ''; }
}

export function walletReturnPath(url: URL, target = url.pathname) {
  const params = new URLSearchParams();
  const wallet = url.searchParams.get('wallet');
  const history = target.startsWith('/staking/');
  if ((history || target.replace(/\/+$/, '') === '/management/transactions') && wallet !== null) params.set('wallet', wallet);
  const failed = url.searchParams.get('switchFailed');
  if ((target === '/' || target === '/setup') && (failed === 'mainnet' || failed === 'testnet')) params.set('switchFailed', failed);
  if (target !== '/setup') {
    for (const value of url.searchParams.getAll('account')) params.append('account', value);
  }
  if (history) for (const key of ['day', 'pool', 'offset']) {
    const value = url.searchParams.get(key);
    if (value) params.set(key, value);
  }
  return params.size ? `${target}?${params}` : target;
}

const walletPages = new Set(['/staking', '/staking/blocks', '/management/accounts', '/trading', '/token-management', '/management/addresses', '/management/utxos', '/management/transactions']);
const writes = new Set([
  '/api/ipfs-upload',
  '/api/bitcoin/link-seed',
]);
const management = new Set(['/management/wallet', '/management/addresses', '/management/utxos', '/management/settings']);

type Probe = {
  walletInfo(): Promise<{ wallet_id: string; account_names?: unknown }>;
  isWalletNotOpenError(error: unknown): boolean;
};

export async function withWalletRequest(request: Request, probe: Probe, next: () => Promise<Response>, pageId?: string, locals?: App.Locals) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  // Astro next accepts an optional rewrite target; never pass the lease's
  // selected-file argument through to it.
  const dispatch = () => next();
  // Management must remain accessible when a wallet is closed or needs
  // recovery. Only expose an account selector for a verified open wallet.
  if (locals && (path === '/management/settings' || path === '/management/wallet' || path === '/management/plugins')) {
    const expected = pageId ?? renderedWalletId();
    if (expected) {
      await withDisplayedWallet(expected, probe.walletInfo, async (_, info) => {
        try { locals.accounts = accountContext(info, walletNetwork(), url.searchParams); }
        catch (error) { if (!(error instanceof AccountUnavailable)) throw error; }
        return new Response(null, { status: 204 });
      }, true);
    }
  }
  if ((request.method === 'GET' && walletPages.has(path)) || (['GET', 'POST'].includes(request.method) && path.startsWith('/staking/pool/'))) {
    const id = pageId ?? renderedWalletId();
    const historyId = path === '/management/transactions' || path.startsWith('/staking/') ? url.searchParams.get('wallet') : null;
    if (!id && historyId === null) return new Response(null, { status: 302, headers: { Location: '/' } });
    if (historyId !== null && historyId !== id) {
      return new Response('This transaction history belongs to another wallet. Reopen the original wallet before checking the payment.', { status: 409 });
    }
    let closed = false;
    const historyOnly = path === '/staking/blocks';
    const response = await withDisplayedWallet(id, async () => {
      try {
        return await probe.walletInfo();
      } catch (error) {
        closed = probe.isWalletNotOpenError(error);
        throw error;
      }
    }, async (_, info) => {
      try {
        const accounts = accountContext(info, walletNetwork(), url.searchParams);
        if (locals) locals.accounts = accounts;
      } catch (error) {
        if (!(error instanceof AccountUnavailable)) throw error;
        return new Response(error.message, { status: 409 });
      }
      // History acquires a fresh read lease for each page, never for timestamp lookups.
      return historyOnly ? new Response(null, { status: 204 }) : dispatch();
    }, request.method === 'GET');
    if (closed && historyId === null) return new Response(null, { status: 302, headers: { Location: '/' } });
    if (response.status === 409) return new Response('Wallet or account changed or unavailable. Return to the dashboard and verify the wallet before continuing.', { status: 409 });
    return historyOnly && response.status === 204 ? dispatch() : response;
  }
  const dispatchAccount = async (info: Awaited<ReturnType<Probe['walletInfo']>>, form?: FormData) => {
    let context;
    try {
      context = accountContext(info, walletNetwork(), url.searchParams);
    } catch (error) {
      if (!(error instanceof AccountUnavailable)) throw error;
      return Response.json({ ok: false, error: error.message }, { status: 409 });
    }
    const target = form ? accountTarget(context, {
      walletId: form.get('wallet_id'), network: form.get('network'), account: form.get('account'),
    }) : requestAccount(context, request.headers);
    if (target === null || (form && ['wallet_id', 'network', 'account'].some(field => form.getAll(field).length !== 1))) {
      return Response.json({ ok: false, error: 'Account changed or unavailable. Check the account and try again.' }, { status: 409 });
    }
    if (locals) { locals.accounts = context; locals.targetAccount = target; }
    return dispatch();
  };
  const scan = request.method === 'GET' && path === '/api/scan-issued-tokens';
  if (scan || (request.method === 'POST' && ['/api/transaction-abandon', '/api/stake-trade', '/api/token-manage', '/api/bridge/ml-intent-tx'].includes(path))) {
    return withDisplayedWallet(request.headers.get('X-Nexus-Wallet'), probe.walletInfo, (_, info) => dispatchAccount(info), scan);
  }
  if (request.method === 'POST' && writes.has(path)) {
    return withDisplayedWallet(request.headers.get('X-Nexus-Wallet'), probe.walletInfo, dispatch);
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
  if (path === '/management/addresses' || path === '/management/utxos' || path === '/management/settings') {
    return withDisplayedWallet(expected, probe.walletInfo, (_, info) => dispatchAccount(info, form));
  }
  return withDisplayedWallet(expected, probe.walletInfo, dispatch);
}
