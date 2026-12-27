import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { METHOD_TIERS } from './mcp-permissions.mjs';

// Capture the real server at registration to exercise SDK defaults and validation without stdio.
const registration = vi.spyOn(McpServer.prototype, 'registerTool');
const { readPerms, rpcCall, tolerant, guarded, toolHandlers } = await import('./mcp-server.mjs');
const server = registration.mock.contexts[0];
registration.mockRestore();

// CI runners have been observed to exceed the 5s default on the sqlite-backed
// readPerms tests under load; give the whole file a generous ceiling instead of
// relying on wall-clock luck.
vi.setConfig({ testTimeout: 30_000 });

let tmp;

/** Write a prefs SQLite with the given key→value (JSON) rows and return its path. */
function prefsDb(name, prefs) {
  const path = join(tmp, `${name}.sqlite`);
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT)');
  const ins = db.prepare('INSERT INTO prefs (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(prefs)) ins.run(k, JSON.stringify(v));
  db.close();
  process.env.PREFS_DB_PATH = path;
  return path;
}

const directory = { wallet_id: 'synthetic', account_names: [null, 'Ops', null] };
const reviewed = { expected_wallet_id: directory.wallet_id, expected_network: 'testnet' };
const okFetch = (result, info = directory) =>
  vi.stubGlobal('fetch', vi.fn(async (_, opts) => ({
    ok: true,
    json: async () => ({ result: JSON.parse(opts.body).method === 'wallet_info' ? info : result }),
  })));

beforeEach(() => {
  vi.stubEnv('NETWORK', 'testnet');
  tmp = mkdtempSync(join(tmpdir(), 'mcp-test-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.PREFS_DB_PATH;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('readPerms - fail closed', () => {
  it('returns all-false when the prefs DB is missing', () => {
    process.env.PREFS_DB_PATH = join(tmp, 'nope.sqlite');
    expect(readPerms()).toEqual({ enabled: false, allowActions: false, allowSpend: false });
  });

  it('returns all-false when the prefs table is absent (corrupt DB)', () => {
    const path = join(tmp, 'corrupt.sqlite');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE other (x)');
    db.close();
    process.env.PREFS_DB_PATH = path;
    expect(readPerms()).toEqual({ enabled: false, allowActions: false, allowSpend: false });
  });

  it('reads all three flags when set', () => {
    prefsDb('full', { 'mcp.enabled': true, 'mcp.allow_actions': true, 'mcp.allow_spend': true });
    expect(readPerms()).toEqual({ enabled: true, allowActions: true, allowSpend: true });
  });

  it('treats missing keys as false', () => {
    prefsDb('partial', { 'mcp.enabled': true });
    expect(readPerms()).toEqual({ enabled: true, allowActions: false, allowSpend: false });
  });
});

describe('shared ML spending cap', () => {
  it('checks both entry points in atoms before calling the daemon', async () => {
    prefsDb('cap', { 'mcp.enabled': true, 'mcp.allow_spend': true, 'mcp.allow_actions': true, 'mcp.max_send_amount': '999999.00000000001' });
    okFetch({ tx_id: 'accepted' });
    const over = '999999.00000000002';
    expect((await toolHandlers.send_coins({ ...reviewed, account: 0, address: 'test', amount: over })).isError).toBe(true);
    for (const amount of [{ decimal: over }, { atoms: '99999900000000002' }, {}, { atoms: '1', decimal: over }]) {
      expect((await toolHandlers.wallet_rpc({ ...reviewed, method: 'address_send', params: { account: 1, amount } })).isError).toBe(true);
    }
    expect((await toolHandlers.wallet_rpc({ ...reviewed, method: 'token_lock_supply', params: { account_index: 1 } })).isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    const params = { account: 1, amount: { decimal: '999999.00000000001' } };
    expect((await toolHandlers.wallet_rpc({ ...reviewed, method: 'address_send', params })).isError).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('guarded - permission gate', () => {
  it('denies and never runs the fn when MCP is disabled', async () => {
    prefsDb('off', { 'mcp.enabled': false });
    const fn = vi.fn();
    const r = await guarded(['account_balance'], fn);
    expect(r.isError).toBe(true);
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs the fn and JSON-wraps the result when allowed', async () => {
    prefsDb('read', { 'mcp.enabled': true });
    const r = await guarded(['account_balance'], async () => ({ coins: '1.5' }));
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain('coins');
  });

  it('denies a spend method when allow_spend is off, before running the fn', async () => {
    prefsDb('readonly', { 'mcp.enabled': true });
    const fn = vi.fn();
    const r = await guarded(['address_send'], fn);
    expect(r.isError).toBe(true);
    expect(fn).not.toHaveBeenCalled();
  });

  it('denies if ANY method in the set is not permitted', async () => {
    prefsDb('actions', { 'mcp.enabled': true, 'mcp.allow_actions': true });
    const fn = vi.fn();
    // address_new (actions, allowed) + address_send (spend, denied) → whole call denied
    const r = await guarded(['address_new', 'address_send'], fn);
    expect(r.isError).toBe(true);
    expect(fn).not.toHaveBeenCalled();
  });

  it('maps a thrown RPC error to a deny result', async () => {
    prefsDb('read2', { 'mcp.enabled': true });
    const r = await guarded(['account_balance'], async () => {
      throw new Error('insufficient funds');
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('insufficient funds');
  });
});

describe('rpcCall', () => {
  it('returns the result on success', async () => {
    okFetch({ height: 42 });
    expect(await rpcCall('node_best_block_height')).toEqual({ height: 42 });
  });

  it('throws on an HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    await expect(rpcCall('x')).rejects.toThrow(/HTTP 500/);
  });

  it('throws on a JSON-RPC error body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ error: { message: 'bad params' } }) })));
    await expect(rpcCall('x')).rejects.toThrow(/bad params/);
  });
});

describe('tolerant', () => {
  it('returns the result when the call succeeds', async () => {
    okFetch(7);
    expect(await tolerant('node_best_block_height', {})).toBe(7);
  });

  it('returns an "unavailable" string when the call fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    expect(await tolerant('x', {})).toMatch(/unavailable/);
  });
});

describe('registered MCP account boundaries', () => {
  const client = new Client({ name: 'account-test', version: '1' });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const calls = () => vi.mocked(fetch).mock.calls.map(([, opts]) => {
    const { method, params } = JSON.parse(opts.body);
    return [method, params];
  });
  beforeAll(async () => {
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
  });
  afterAll(() => client.close());
  beforeEach(() => {
    prefsDb('accounts', { 'mcp.enabled': true, 'mcp.allow_actions': true, 'mcp.allow_spend': true });
    okFetch({});
  });

  it.each([0, 1, 2])('keeps explicit account %i across composite reads and rechecks before each write', async account => {
    const args = { account };
    await call('list_transactions', args);
    await call('get_staking_overview', args);
    await call('list_orders', args);
    await call('list_orders', { ...args, scope: 'all' });
    await call('new_address', { ...reviewed, account });
    await call('set_staking', { ...reviewed, account, enabled: true });
    await call('send_coins', { ...reviewed, account, address: 'recipient', amount: '1' });
    expect(calls()).toEqual([
      ['transaction_list_by_address', { account, address: null, limit: 50 }],
      ['transaction_list_pending', { account }],
      ['staking_status', { account }],
      ['staking_list_pools', { account }],
      ['delegation_list_ids', { account }],
      ['staking_list_created_block_ids_paginated', { account, limit: 50 }],
      ['order_list_own', { account }],
      ['order_list_all_active', { account, ask_currency: null, give_currency: null }],
      ['wallet_info', {}], ['address_new', { account }],
      ['wallet_info', {}], ['staking_start', { account }],
      ['wallet_info', {}], ['address_send', { account, address: 'recipient', amount: { decimal: '1' }, selected_utxos: [], options: {} }],
    ]);
  });

  it.each([
    ['get_balance', {}], ['list_addresses', {}], ['list_transactions', {}], ['list_utxos', {}],
    ['get_staking_overview', {}], ['list_orders', {}], ['new_address', reviewed],
    ['set_staking', { ...reviewed, enabled: false }], ['send_coins', { ...reviewed, address: 'recipient', amount: '1' }],
  ])('rejects an omitted account for %s before RPC', async (name, args) => {
    expect((await call(name, args)).isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires an explicit U31 for named and raw scoped calls', async () => {
    for (const account of [-1, 0.5, '1', 'all', null, 2 ** 31]) {
      expect((await call('new_address', { ...reviewed, account })).isError).toBe(true);
      expect((await call('wallet_rpc', { method: 'account_balance', params: { account } })).isError).toBe(true);
      expect((await call('wallet_rpc', { ...reviewed, method: 'staking_stop', params: { account } })).isError).toBe(true);
      expect((await call('wallet_rpc', { ...reviewed, method: 'token_lock_supply', params: { account_index: account } })).isError).toBe(true);
    }
    for (const method of ['account_balance', ...Object.keys(METHOD_TIERS).filter(m => METHOD_TIERS[m] !== 'read')]) {
      expect((await call('wallet_rpc', { ...reviewed, method })).isError, method).toBe(true);
    }
    for (const method of ['address_send', 'token_lock_supply']) {
      const wrong = method === 'address_send' ? { account_index: 1 } : { account: 1 };
      for (const params of [wrong, { account: 1, account_index: 2 }]) {
        expect((await call('wallet_rpc', { ...reviewed, method, params })).isError).toBe(true);
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks grants before any directory probe and denies wallet-wide lock even with all grants', async () => {
    for (const method of ['account_create', 'account_rename', 'wallet_lock_private_keys']) {
      expect((await call('wallet_rpc', { ...reviewed, method, params: { account: 1 } })).isError).toBe(true);
    }
    prefsDb('disabled', { 'mcp.enabled': false, 'mcp.allow_actions': true, 'mcp.allow_spend': true });
    expect((await call('set_staking', { ...reviewed, account: 1, enabled: true })).isError).toBe(true);
    prefsDb('spend-only', { 'mcp.enabled': true, 'mcp.allow_spend': true });
    expect((await call('new_address', { ...reviewed, account: 1 })).isError).toBe(true);
    expect((await call('wallet_rpc', { ...reviewed, method: 'staking_stop', params: { account: 1 } })).isError).toBe(true);
    prefsDb('actions-only', { 'mcp.enabled': true, 'mcp.allow_actions': true });
    expect((await call('send_coins', { ...reviewed, account: 1, address: 'recipient', amount: '1' })).isError).toBe(true);
    expect((await call('wallet_rpc', { ...reviewed, method: 'address_send', params: { account: 1 } })).isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps status wallet-wide and passes explicit raw account fields through unchanged', async () => {
    const status = await call('get_status', {});
    expect(JSON.parse(status.content[0].text)).toEqual({ network: 'testnet', node_height: {}, chainstate: {}, wallet: directory, wallet_best_block: {} });
    await call('wallet_rpc', { method: 'wallet_info' });
    await call('wallet_rpc', { method: 'account_balance', params: { account: 2 ** 31 - 1 } });
    await call('wallet_rpc', { ...reviewed, method: 'transaction_abandon', params: { account: 1, transaction_id: 'id' } });
    await call('wallet_rpc', { ...reviewed, method: 'token_lock_supply', params: { account_index: 2 } });
    expect(calls()).toEqual([
      ['node_best_block_height', {}], ['node_chainstate_info', {}], ['wallet_info', {}], ['wallet_best_block', {}],
      ['wallet_info', {}], ['account_balance', { account: 2 ** 31 - 1 }],
      ['wallet_info', {}], ['transaction_abandon', { account: 1, transaction_id: 'id' }],
      ['wallet_info', {}], ['token_lock_supply', { account_index: 2 }],
    ]);
  });

  const writes = [
    ['new_address', { account: 1 }],
    ['set_staking', { account: 1, enabled: false }],
    ['send_coins', { account: 1, address: 'recipient', amount: '1' }],
    ['wallet_rpc', { method: 'staking_start', params: { account: 1 } }],
    ['wallet_rpc', { method: 'token_lock_supply', params: { account_index: 1 } }],
    ['wallet_rpc', { method: 'address_send', params: { account: 1 } }],
  ];

  it('requires both reviewed fields and rejects the wrong network before any RPC', async () => {
    for (const [name, args] of writes) {
      for (const target of [
        {}, { expected_wallet_id: directory.wallet_id }, { expected_network: 'testnet' },
        { ...reviewed, expected_wallet_id: ' ' }, { ...reviewed, expected_network: 'mainnet' },
      ]) {
        expect((await call(name, { ...target, ...args })).isError, name).toBe(true);
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('denies every raw mutation with an account but no reviewed target', async () => {
    for (const [method, tier] of Object.entries(METHOD_TIERS)) {
      if (tier === 'read') continue;
      const params = method === 'token_lock_supply' ? { account_index: 1 } : { account: 1 };
      expect((await call('wallet_rpc', { method, params })).isError, method).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a wallet switch after review even when the same index and names exist', async () => {
    const { network, wallet } = JSON.parse((await call('get_status', {})).content[0].text);
    const target = { expected_network: network, expected_wallet_id: wallet.wallet_id };
    okFetch({}, { ...directory, wallet_id: 'other' });
    for (const [name, args] of writes) {
      expect((await call(name, { ...target, ...args })).isError, name).toBe(true);
    }
    expect(calls()).toEqual(Array(writes.length).fill(['wallet_info', {}]));
  });

  it('rejects binding fields inside raw daemon params, even alongside a valid target', async () => {
    for (const field of Object.keys(reviewed)) {
      const params = { account: 1, [field]: 'other' };
      expect((await call('wallet_rpc', { ...reviewed, method: 'address_new', params })).isError).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[undefined, 'mainnet'], ['', 'mainnet'], ['REGTEST', 'regtest']])(
    'reports and enforces the runtime network for NETWORK=%s', async (configured, network) => {
      vi.stubEnv('NETWORK', configured);
      const status = JSON.parse((await call('get_status', {})).content[0].text);
      expect(status.network).toBe(network);
      vi.mocked(fetch).mockClear();
      expect((await call('new_address', { ...reviewed, account: 0 })).isError).toBe(true);
      expect((await call('new_address', { ...reviewed, expected_network: network, account: 0 })).isError).toBeUndefined();
      expect(calls()).toEqual([['wallet_info', {}], ['address_new', { account: 0 }]]);
    },
  );

  it('refuses missing, malformed or incomplete directories and absent accounts before writing', async () => {
    for (const info of [null, {}, { wallet_id: 'w' }, { account_names: [null, null] },
      { ...directory, wallet_id: '' }, { ...directory, wallet_id: ` ${directory.wallet_id}` },
      { ...directory, account_names: [] }, { ...directory, account_names: 'bad' },
      { ...directory, account_names: [null, null, 42] }, { ...directory, account_names: Array(2) },
      { ...directory, account_names: [null] }]) {
      okFetch({}, info);
      for (const [name, args] of writes) {
        expect((await call(name, { ...reviewed, ...args })).isError, name).toBe(true);
      }
      expect(calls()).toEqual(Array(writes.length).fill(['wallet_info', {}]));
    }
  });

  it('never writes when the active wallet probe fails', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    expect((await call('new_address', { ...reviewed, account: 0 })).isError).toBe(true);
    expect(calls()).toEqual([['wallet_info', {}]]);
  });
});

describe('tool handlers - end to end under full permissions', () => {
  it('every registered tool runs and returns a non-error result', async () => {
    prefsDb('all', { 'mcp.enabled': true, 'mcp.allow_actions': true, 'mcp.allow_spend': true });
    okFetch({});
    const calls = [
      ['get_status', {}],
      ['get_balance', { account: 0, with_locked: 'Unlocked' }],
      ['list_addresses', { account: 0, include_change: false }],
      ['list_transactions', { account: 0, limit: 50 }],
      ['list_utxos', { account: 0 }],
      ['get_staking_overview', { account: 0 }],
      ['list_orders', { account: 0, scope: 'own' }],
      ['list_orders', { account: 0, scope: 'all' }],
      ['new_address', { ...reviewed, account: 0 }],
      ['set_staking', { ...reviewed, account: 0, enabled: true }],
      ['set_staking', { ...reviewed, account: 0, enabled: false }],
      ['send_coins', { ...reviewed, account: 0, address: 'mtc1qexample', amount: '1.5' }],
      ['wallet_rpc', { method: 'account_balance', params: { account: 0 } }],
    ];
    for (const [name, args] of calls) {
      const r = await toolHandlers[name](args);
      expect(r.isError, `${name} should not error`).toBeUndefined();
    }
  });

  it('passes a staking cursor and keeps the block array alongside the next cursor', async () => {
    prefsDb('staking', { 'mcp.enabled': true });
    const cursor = { id: '1'.repeat(64), height: 50 };
    const next_cursor = { id: '2'.repeat(64), height: 49 };
    const blocks = [{ ...next_cursor, pool_id: 'P' }];
    okFetch({ blocks, next_cursor });
    const response = await toolHandlers.get_staking_overview({ account: 2, limit: 1, cursor });
    expect(JSON.parse(response.content[0].text)).toMatchObject({ created_blocks: blocks, next_cursor });
    expect(vi.mocked(fetch).mock.calls.map(([, opts]) => JSON.parse(opts.body))).toContainEqual(
      expect.objectContaining({ method: 'staking_list_created_block_ids_paginated', params: { account: 2, limit: 1, cursor } }),
    );
  });

  it('a spend tool is blocked when only read access is granted', async () => {
    prefsDb('readonly2', { 'mcp.enabled': true });
    okFetch({});
    const r = await toolHandlers.send_coins({ ...reviewed, account: 0, address: 'mtc1qexample', amount: '1.5' });
    expect(r.isError).toBe(true);
  });

  it('wallet_rpc escape hatch cannot reach an unmapped method', async () => {
    prefsDb('all2', { 'mcp.enabled': true, 'mcp.allow_actions': true, 'mcp.allow_spend': true });
    okFetch({});
    const r = await toolHandlers.wallet_rpc({ ...reviewed, method: 'wallet_show_seed_phrase', params: {} });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not available/);
  });
});
