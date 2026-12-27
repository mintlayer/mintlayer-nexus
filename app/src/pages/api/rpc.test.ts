/**
 * Tests for /api/rpc - the browser-facing RPC proxy.
 *
 * Security boundary: allowlist enforcement, rate limiting, request validation.
 * The handler is a plain async function; we call it directly with a synthetic
 * Request, no Astro runtime needed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ALLOWED_RPC_METHODS } from '@/lib/rpc-allowlist';

// vi.mock is hoisted before imports by Vitest
vi.mock('@/lib/wallet-rpc', () => ({
  walletInfo: async () => ({ wallet_id: 'active', account_names: [null, 'Ops'] }),
  rpcCall: vi.fn(),
  WalletRpcError: class WalletRpcError extends Error {
    code: number;
    constructor(message: string, code: number) {
      super(message);
      this.name = 'WalletRpcError';
      this.code = code;
    }
  },
}));

vi.mock('@/lib/prefs-db', () => ({ getPref: (key: string) => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'active' } : null }));
vi.mock('@/lib/auth', () => ({
  checkRpcRateLimit: vi.fn().mockReturnValue(true),
  getClientAddress: vi.fn(),
}));

import { POST } from '@/pages/api/rpc';
import { rpcCall, WalletRpcError } from '@/lib/wallet-rpc';
import { checkRpcRateLimit, getClientAddress } from '@/lib/auth';
import { makeApiContext } from '@/test/api-context';

afterEach(() => {
  vi.clearAllMocks();
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeReq(body: unknown, ip = '1.2.3.4'): Request {
  return new Request('http://localhost/api/rpc', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
      'X-Nexus-Wallet': 'active',
      'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase(),
      'X-Nexus-Account': '0',
    },
    body: JSON.stringify(body),
  });
}

it.each(['address_show', 'address_new', 'account_balance', 'order_list_own', 'account_utxos', 'transaction_list_pending', 'staking_start', 'staking_stop'])('rejects stale %s requests before dispatch', async method => {
  const request = makeReq({ method });
  request.headers.set('X-Nexus-Wallet', 'previous');
  const res = await POST(makeApiContext({ request }));
  expect(res.status).toBe(409);
  expect(rpcCall).not.toHaveBeenCalled();
});

async function postRpc(body: unknown, ip = '1.2.3.4') {
  const res = await POST(makeApiContext({
    request: makeReq(body, ip),
    clientAddress: '192.168.1.7', // socket peer address, as Astro would provide
  }));
  const json = await res.json() as Record<string, unknown>;
  return { status: res.status, json, headers: res.headers };
}

// ── Rate limiting ─────────────────────────────────────────────────────────────

describe('rate limiting', () => {
  it('returns 429 when rate limit is exceeded', async () => {
    vi.mocked(checkRpcRateLimit).mockReturnValueOnce(false);
    const { status, json } = await postRpc({ method: 'wallet_info', params: {} });
    expect(status).toBe(429);
    expect(json).toMatchObject({ ok: false, error: { message: 'Rate limit exceeded' } });
  });

  it('keys the rate limit on the resolved client address (socket first)', async () => {
    vi.mocked(getClientAddress).mockReturnValueOnce('203.0.113.9');
    await postRpc({ method: 'node_best_block_height' });
    expect(getClientAddress).toHaveBeenCalledWith(expect.any(Request), '192.168.1.7');
    expect(checkRpcRateLimit).toHaveBeenCalledWith('203.0.113.9');
  });

  it('delegates address resolution to getClientAddress (TRUST_PROXY handling lives there)', async () => {
    vi.mocked(getClientAddress).mockReturnValueOnce('203.0.113.10');
    await postRpc({ method: 'node_best_block_height' }, '5.5.5.5');
    expect(checkRpcRateLimit).toHaveBeenCalledWith('203.0.113.10');
  });


  it('uses "unknown" when no socket address is available', async () => {
    vi.mocked(getClientAddress).mockReturnValueOnce('unknown');
    const res = await POST(makeApiContext({ request: makeReq({ method: 'node_best_block_height' }) }));
    expect(res.status).toBe(200);
    expect(checkRpcRateLimit).toHaveBeenCalledWith('unknown');
  });

});

// ── Request validation ────────────────────────────────────────────────────────

describe('request validation', () => {
  it('returns 400 for invalid JSON body', async () => {
    const req = new Request('http://localhost/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '1.2.3.4' },
      body: 'not-json',
    });
    const res = await POST({ request: req } as Parameters<typeof POST>[0]);
    const json = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(400);
    expect(json).toMatchObject({ ok: false });
  });

  it('returns 400 when method is missing', async () => {
    const { status, json } = await postRpc({ params: {} });
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false });
  });

  it('returns 400 when method is an empty string', async () => {
    const { status, json } = await postRpc({ method: '', params: {} });
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false });
  });

  it('returns 400 when method is a number', async () => {
    const { status, json } = await postRpc({ method: 42, params: {} });
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false });
  });

  it('returns 400 when method is null', async () => {
    const { status, json } = await postRpc({ method: null, params: {} });
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false });
  });
});

// ── Allowlist enforcement ─────────────────────────────────────────────────────

// Derive the test list from the canonical allowlist so they stay in sync
const ALLOWED_METHODS = [...ALLOWED_RPC_METHODS];

describe('allowlist enforcement - allowed methods', () => {
  beforeEach(() => {
    vi.mocked(rpcCall).mockResolvedValue({ foo: 'bar' });
  });

  it.each(ALLOWED_METHODS)('allows method "%s"', async (method) => {
    // wallet_set_lookahead_size is server-clamped to [0, 10000]; empty
    // params would be rejected before the proxy call.
    const params = method === 'wallet_set_lookahead_size' ? { lookahead_size: 100 } : { account: 0 };
    const { status, json } = await postRpc({ method, params });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true });
  });

  it.each(['staking_start', 'staking_stop', 'address_new', 'account_balance', 'order_list_own', 'delegation_list_ids'])('binds %s to the reviewed network and an existing account', async method => {
    for (const [header, account] of [['1', 0], ['all', 1], ['2', 2], ['1', '1'], ['0', undefined], ['', 0]] as const) {
      const request = makeReq({ method, params: { account } });
      request.headers.set('X-Nexus-Account', header);
      expect((await POST(makeApiContext({ request }))).status).toBe(409);
    }
    const wrong = makeReq({ method, params: { account: 0 } });
    wrong.headers.set('X-Nexus-Network', 'wrong-network');
    expect((await POST(makeApiContext({ request: wrong }))).status).toBe(409);
    expect(rpcCall).not.toHaveBeenCalled();
    const request = makeReq({ method, params: { account: 1 } });
    request.headers.set('X-Nexus-Account', '1');
    expect((await POST(makeApiContext({ request }))).status).toBe(200);
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith(method, { account: 1 });
  });

  it('clamps wallet_set_lookahead_size to a sane maximum', async () => {
    const tooBig = await postRpc({ method: 'wallet_set_lookahead_size', params: { lookahead_size: 999999 } });
    expect(tooBig.status).toBe(400);
    expect(rpcCall).not.toHaveBeenCalled();

    const nonInt = await postRpc({ method: 'wallet_set_lookahead_size', params: { lookahead_size: 'big' } });
    expect(nonInt.status).toBe(400);

    const ok = await postRpc({ method: 'wallet_set_lookahead_size', params: { lookahead_size: 250 } });
    expect(ok.status).toBe(200);
    expect(rpcCall).toHaveBeenCalledWith('wallet_set_lookahead_size', { lookahead_size: 250 });
  });
});

describe('allowlist enforcement - blocked methods', () => {
  it.each([
    'wallet_delete',
    'admin_shutdown',
    'node_shutdown',
    '../../etc/passwd',
    '__proto__',
    'constructor',
    'WALLET_INFO', // case-sensitive - uppercase not allowed
    'open_wallet',             // old wrong name - must be blocked
    'create_wallet',           // old wrong name - must be blocked
    'wallet_open',             // server-side only - must not be callable via proxy
    'wallet_create',           // server-side only - must not be callable via proxy
    'wallet_show_seed_phrase', // sensitive - server-side only
    'wallet_lock_private_keys', // wallet-wide staking guard lives on the management page
    'wallet_unlock_private_keys', // sensitive - server-side only
    'address_send',            // money movement - TOTP step-up via /api/send only
    'token_send',              // money movement - TOTP step-up via /api/send only
    'address_sweep_spendable', // money movement - full-drain sweep, no cookie-only path
    // Staking/pool/delegation fund-movement methods - TOTP step-up via
    // /api/stake-trade only (pool creation burns ~1000 ML; stake/withdraw
    // move coins; sweep drains a delegation).
    'staking_create_pool',
    'staking_decommission_pool',
    'delegation_create',
    'delegation_stake',
    'delegation_withdraw',
    'staking_sweep_delegation',
    // Order placement/filling/cancellation - fund-movement transactions,
    // TOTP step-up via /api/stake-trade only (shared with the NFT marketplace).
    'order_create',
    'order_fill',
    'order_conclude',
    // Token authority methods - TOTP step-up via /api/token-manage only
    // (issue/mint mutate supply + burn fees; lock_supply and an is_unfreezable
    // freeze are irreversible; change_authority hands the token away).
    'token_issue_new',
    'token_nft_issue_new',
    'token_mint',
    'token_unmint',
    'token_lock_supply',
    'token_freeze',
    'token_unfreeze',
    'token_change_authority',
    'token_change_metadata_uri',
  ])('blocks method "%s"', async (method) => {
    const { status, json } = await postRpc({ method, params: {} });
    expect(status).toBe(403);
    expect(json).toMatchObject({ ok: false });
  });
});

// ── Params normalization ──────────────────────────────────────────────────────

describe('params normalization', () => {
  beforeEach(() => {
    vi.mocked(rpcCall).mockResolvedValue(null);
  });

  it('passes {} to rpcCall when params is null', async () => {
    await postRpc({ method: 'wallet_info', params: null });
    expect(rpcCall).toHaveBeenCalledWith('wallet_info', {});
  });

  it('passes {} to rpcCall when params is an array', async () => {
    await postRpc({ method: 'wallet_info', params: [1, 2, 3] });
    expect(rpcCall).toHaveBeenCalledWith('wallet_info', {});
  });

  it('passes {} to rpcCall when params is omitted', async () => {
    await postRpc({ method: 'wallet_info' });
    expect(rpcCall).toHaveBeenCalledWith('wallet_info', {});
  });

  it('passes the params object through when valid', async () => {
    const params = { account: 0, foo: 'bar' };
    await postRpc({ method: 'wallet_info', params });
    expect(rpcCall).toHaveBeenCalledWith('wallet_info', params);
  });
});

// ── Success path ──────────────────────────────────────────────────────────────

describe('success path', () => {
  it('returns {ok: true, result} with status 200', async () => {
    const mockResult = { wallet_id: 'w1', account_names: [null] };
    vi.mocked(rpcCall).mockResolvedValueOnce(mockResult);
    const { status, json } = await postRpc({ method: 'wallet_info', params: {} });
    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, result: mockResult });
  });

  it('returns Content-Type: application/json on success', async () => {
    vi.mocked(rpcCall).mockResolvedValueOnce({});
    const { headers } = await postRpc({ method: 'wallet_info', params: {} });
    expect(headers.get('Content-Type')).toBe('application/json');
  });
});

// ── Error paths ───────────────────────────────────────────────────────────────

describe('error paths', () => {
  it('returns 502 with {ok: false, error} on WalletRpcError', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(new WalletRpcError('daemon error', -32601));
    const { status, json } = await postRpc({ method: 'wallet_info', params: {} });
    expect(status).toBe(502);
    expect(json).toMatchObject({ ok: false, error: { message: 'daemon error', code: -32601 } });
  });

  it('returns 502 with code -1 on generic Error', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(new Error('unexpected'));
    const { status, json } = await postRpc({ method: 'wallet_info', params: {} });
    expect(status).toBe(502);
    expect(json).toMatchObject({ ok: false, error: { code: -1 } });
  });

  it('does not leak internal error messages from generic errors', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(new Error('connect ECONNREFUSED wallet-rpc-daemon:3034'));
    const { json } = await postRpc({ method: 'wallet_info', params: {} });
    const error = (json as { error: { message: string } }).error;
    expect(error.message).not.toContain('wallet-rpc-daemon');
    expect(error.message).not.toContain('ECONNREFUSED');
    expect(error.message).toBe('The wallet service is unavailable. Check that all services are running.');
  });

  it('redacts transport errors (-32000) that carry the daemon URL', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(
      new WalletRpcError('Cannot reach wallet-rpc-daemon at http://127.0.0.1:8256: connect ECONNREFUSED', -32000),
    );
    const { json } = await postRpc({ method: 'wallet_info', params: {} });
    const error = (json as { error: { message: string } }).error;
    expect(error.message).not.toContain('127.0.0.1');
    expect(error.message).not.toContain('8256');
    expect(error.message).toBe('The wallet service is unavailable. Check that all services are running.');
  });

  it('redacts daemon HTTP 5xx but still forwards user-level RPC errors', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(
      new WalletRpcError('HTTP 503 Service Unavailable from wallet-rpc-daemon', 503),
    );
    const redacted = await postRpc({ method: 'wallet_info', params: {} });
    const errBody = (redacted.json as { error: { message: string } }).error;
    expect(errBody.message).not.toContain('503');
    expect(errBody.message).toBe('The wallet service is unavailable. Check that all services are running.');

    vi.mocked(rpcCall).mockRejectedValueOnce(
      // The daemon maps all application errors (wallet closed, not enough
      // funds, bad ids) to code -1 - the code real toasts depend on.
      new WalletRpcError('Not enough funds to cover transaction', -1),
    );
    const forwarded = await postRpc({ method: 'wallet_info', params: {} });
    const fwdBody = (forwarded.json as { error: { message: string; code: number } }).error;
    expect(fwdBody.message).toBe('Not enough funds to cover transaction');
    expect(fwdBody.code).toBe(-1);
  });

  it('redacts the transport band and non-negative codes even when shaped as WalletRpcError', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(
      new WalletRpcError('HTTP 401 Unauthorized from wallet-rpc-daemon', 401),
    );
    const auth = await postRpc({ method: 'wallet_info', params: {} });
    expect((auth.json as { error: { message: string } }).error.message)
      .toBe('The wallet service is unavailable. Check that all services are running.');

    vi.mocked(rpcCall).mockRejectedValueOnce(
      new WalletRpcError('No wallet opened', -32000),
    );
    const transport = await postRpc({ method: 'wallet_info', params: {} });
    expect((transport.json as { error: { message: string } }).error.message)
      .toBe('The wallet service is unavailable. Check that all services are running.');
  });

  it('returns Content-Type: application/json on error responses', async () => {
    vi.mocked(rpcCall).mockRejectedValueOnce(new Error('fail'));
    const { headers } = await postRpc({ method: 'wallet_info', params: {} });
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('returns Content-Type: application/json on 400 validation errors', async () => {
    const { headers } = await postRpc({ method: '', params: {} });
    expect(headers.get('Content-Type')).toBe('application/json');
  });
});
