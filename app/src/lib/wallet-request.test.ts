import { describe, expect, it, vi } from 'vitest';
import { walletReturnPath, withWalletRequest } from './wallet-request';
import { withWalletLifecycle } from './wallet-selection';

vi.mock('./prefs-db', () => ({ getPref: (key: string) => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'B' } : null }));
const probe = { walletInfo: async () => ({ wallet_id: 'B', account_names: [null, 'Ops'] }), isWalletNotOpenError: () => false };
const next = vi.fn(async () => new Response());

describe('rendered wallet identity', () => {
  it('preserves the history identity and rollback notice across navigation', () => {
    expect(walletReturnPath(new URL('http://localhost/management/transactions?wallet=A&junk=1'))).toBe('/management/transactions?wallet=A');
    expect(walletReturnPath(new URL('http://localhost/?switchFailed=testnet'), '/setup')).toBe('/setup?switchFailed=testnet');
    expect(walletReturnPath(new URL('http://localhost/?switchFailed=other'), '/setup')).toBe('/setup');
  });

  it('retains explicit account scope with payment history and across login', () => {
    expect(walletReturnPath(new URL('http://localhost/management/transactions?account=2&wallet=A&junk=1'))).toBe('/management/transactions?wallet=A&account=2');
    expect(walletReturnPath(new URL('http://localhost/staking?account=all&after=old'))).toBe('/staking?account=all');
    expect(walletReturnPath(new URL('http://localhost/?account=1'))).toBe('/?account=1');
    expect(walletReturnPath(new URL('http://localhost/staking/blocks?account=2&wallet=A&day=2026-11-20'))).toBe('/staking/blocks?wallet=A&account=2&day=2026-11-20');
    expect(walletReturnPath(new URL('http://localhost/?account=1'), '/setup')).toBe('/setup');
  });

  it('derives account context only from the verified probe, once per tab', async () => {
    const walletInfo = vi.fn(probe.walletInfo);
    for (const scope of [1, 'all', 0]) {
      const locals: App.Locals = {};
      const res = await withWalletRequest(new Request(`http://localhost/staking?account=${scope}`), { ...probe, walletInfo }, async () => {
        expect(locals.accounts).toMatchObject({ walletId: 'B', scope, accounts: [{ index: 0 }, { index: 1, name: 'Ops' }] });
        return new Response();
      }, 'B', locals);
      expect(res.status).toBe(200);
    }
    expect(walletInfo).toHaveBeenCalledTimes(3);
  });

  it.each(['/staking?account=2', '/staking/pool/abc?account=999', '/staking/blocks?account=1&account=0', '/management/accounts?account=00'])('refuses unavailable scope without a fallback for %s', async path => {
    const run = vi.fn(async () => new Response());
    expect((await withWalletRequest(new Request('http://localhost' + path), probe, run, 'B', {})).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['/management/settings', '/management/wallet', '/management/plugins'])('preserves verified tab scope on %s without blocking closed-wallet management', async page => {
    const request = new Request(`http://localhost${page}?account=1`);
    const locals: App.Locals = {};
    const result = await withWalletRequest(request, probe, next, 'B', locals);
    expect(result.status).toBe(200);
    expect(locals.accounts?.scope).toBe(1);
    const other: App.Locals = {};
    const absent = { ...probe, walletInfo: async () => { throw new Error('closed'); } };
    expect((await withWalletRequest(request, absent, next, 'B', other)).status).toBe(200);
    expect(other.accounts).toBeUndefined();
    expect((await withWalletRequest(request, probe, next, 'wrong', other)).status).toBe(200);
    expect(other.accounts).toBeUndefined();
  });

  it('does not populate locals for a mismatched wallet', async () => {
    const locals: App.Locals = {};
    const result = await withWalletRequest(new Request('http://localhost/staking'), probe, next, 'A', locals);
    expect(result.status).toBe(409);
    expect(locals.accounts).toBeUndefined();
  });

  it('does not pass the wallet object to Astro next as a rewrite payload', async () => {
    next.mockClear();
    await withWalletRequest(new Request('http://localhost/api/stake-trade', { method: 'POST', headers: { 'X-Nexus-Wallet': 'B', 'X-Nexus-Account': '0', 'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase() } }), probe, next);
    expect(next).toHaveBeenCalledWith();
  });

  it('refuses to show a different wallet history after an uncertain send', async () => {
    next.mockClear();
    const request = new Request('http://localhost/management/transactions?wallet=A');
    expect((await withWalletRequest(request, probe, next)).status).toBe(409);
    expect(next).not.toHaveBeenCalled();
  });

  it('does not populate an old token list from a new wallet', async () => {
    next.mockClear();
    const request = new Request('http://localhost/api/scan-issued-tokens', { headers: { 'X-Nexus-Wallet': 'A' } });
    expect((await withWalletRequest(request, probe, next)).status).toBe(409);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['/management/addresses','/management/utxos'])('binds %s form to a single visible source before dispatch', async path => {
    const post = async (account: string, scope: string, network = (process.env.NETWORK || 'mainnet').toLowerCase()) => {
      const locals: App.Locals = {};
      const body = new URLSearchParams({ action: 'consolidate', wallet_id: 'B', network, account });
      if (account === 'duplicate') { body.set('account', '1'); body.append('account', '0'); }
      const request = new Request(`http://localhost${path}?account=${scope}`, { method: 'POST', body });
      return withWalletRequest(request, probe, async () => {
        expect(locals.targetAccount).toBe(1);
        expect(locals.accounts?.accounts).toHaveLength(2);
        return new Response();
      }, 'B', locals);
    };
    expect((await post('1', 'all')).status).toBe(200);
    expect((await post('1', '1')).status).toBe(200);
    expect((await post('1', '0')).status).toBe(409);
    expect((await post('duplicate', 'all')).status).toBe(409);
    expect((await post('1', 'all', 'wrong')).status).toBe(409);
    expect((await post('2', 'all')).status).toBe(409);
  });

  it.each(['/api/transaction-abandon', '/api/stake-trade', '/api/token-manage', '/api/scan-issued-tokens', '/api/bridge/ml-intent-tx'])('binds %s to a concrete verified account', async path => {
    const locals: App.Locals = {};
    const headers = new Headers({ 'X-Nexus-Wallet': 'B', 'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase() });
    const run = () => withWalletRequest(new Request(`http://localhost${path}`, { method: path.endsWith('scan-issued-tokens') ? 'GET' : 'POST', headers }), probe, next, 'B', locals);
    expect((await run()).status).toBe(409);
    headers.set('X-Nexus-Account', '1');
    expect((await run()).status).toBe(200);
    expect(locals.targetAccount).toBe(1);
  });

  it('refuses a stale Telegram approval but does not gate unrelated settings', async () => {
    const post = (section: string) => withWalletRequest(new Request('http://localhost/management/settings', {
      method: 'POST', body: new URLSearchParams({ section, wallet_id: 'A' }),
    }), probe, next);
    expect((await post('telegram_approve')).status).toBe(409);
    expect((await post('telegram_notifications')).status).toBe(200);
  });

  it('binds a Telegram approval to its explicit account and verified tab scope', async () => {
    const run = async (scope: string, account: string | null) => {
      const locals: App.Locals = {};
      const body = new URLSearchParams({ section: 'telegram_approve', wallet_id: 'B', network: (process.env.NETWORK || 'mainnet').toLowerCase() });
      if (account !== null) body.set('account', account);
      const req = new Request(`http://localhost/management/settings?account=${scope}`, { method: 'POST', body });
      return withWalletRequest(req, probe, async () => {
        expect(locals.targetAccount).toBe(0);
        return new Response();
      }, 'B', locals);
    };
    expect((await run('all', null)).status).toBe(409);
    expect((await run('1', '0')).status).toBe(409);
    expect((await run('0', '0')).status).toBe(200);
  });

  it('keeps recovery possible without allowing stale closed-wallet imports', async () => {
    const closed = { walletInfo: async () => { throw new Error('closed'); }, isWalletNotOpenError: () => true };
    const post = (wallet_id: string) => withWalletRequest(new Request('http://localhost/management/wallet', {
      method: 'POST', body: new URLSearchParams({ action: 'import_seed', wallet_id, closed: '1' }),
    }), closed, next);
    expect((await post('A')).status).toBe(409);
    expect((await post('B')).status).toBe(200);
  });

  it('lets issued-token scans overlap without letting a switch interrupt them', async () => {
    const request = new Request('http://localhost/api/scan-issued-tokens', { headers: { 'X-Nexus-Wallet': 'B', 'X-Nexus-Account': '1', 'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase() } });
    const result = await withWalletRequest(request, probe, async () => {
      await expect(withWalletLifecycle(async () => {})).rejects.toThrow('in progress');
      return withWalletRequest(request, probe, next);
    });
    expect(result.status).toBe(200);
  });

  it('returns to the dashboard for a closed wallet instead of rendering a conflict page', async () => {
    const closed = { walletInfo: async () => { throw new Error('closed'); }, isWalletNotOpenError: () => true };
    const res = await withWalletRequest(new Request('http://localhost/staking'), closed, next);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
  });

  it.each(['/staking', '/management/addresses', '/management/utxos', '/management/transactions', '/trading', '/token-management'])('keeps %s reads bound from verification through rendering', async page => {
    const request = new Request('http://localhost' + page);
    next.mockClear();
    const other = { ...probe, walletInfo: async () => ({ wallet_id: 'external' }) };
    expect((await withWalletRequest(request, other, next)).status).toBe(409);
    expect(next).not.toHaveBeenCalled();
    const result = await withWalletRequest(request, probe, async () => {
      await expect(withWalletLifecycle(async () => {})).rejects.toThrow('in progress');
      return new Response();
    });
    expect(result.status).toBe(200);
  });

  it.each(['/api/ipfs-upload', '/api/stake-trade', '/api/token-manage', '/api/bitcoin/link-seed', '/api/bridge/ml-intent-tx', '/api/transaction-abandon'])('rejects a stale or absent identity before %s', async path => {
    for (const wallet of ['A', '', 'B']) {
      next.mockClear();
      const request = new Request('http://localhost' + path, { method: 'POST', headers: { 'X-Nexus-Wallet': wallet, 'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase(), 'X-Nexus-Account': '1' }, body: new FormData() });
      const res = await withWalletRequest(request, probe, next);
      expect(res.status).toBe(wallet === 'B' ? 200 : 409);
      expect(next).toHaveBeenCalledTimes(wallet === 'B' ? 1 : 0);
    }
  });
  it.each([['addresses','consolidate'], ['utxos','consolidate'], ['wallet','show_seed'], ['wallet','close_wallet'], ['wallet','import_seed'], ['wallet','unlock']])('guards %s %s before step-up', async (page, action) => {
    const post = (wallet_id: string) => withWalletRequest(new Request('http://localhost/management/' + page, {
      method: 'POST', body: new URLSearchParams({ action, wallet_id, account: '1', network: (process.env.NETWORK || 'mainnet').toLowerCase() }),
    }), probe, next);
    next.mockClear();
    expect((await post('A')).status).toBe(409);
    expect((await withWalletLifecycle(() => post('B'))).status).toBe(409);
    expect(next).not.toHaveBeenCalled();
    expect((await post('B')).status).toBe(200);
  });
});
