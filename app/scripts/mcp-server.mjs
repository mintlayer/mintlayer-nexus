#!/usr/bin/env node
/**
 * Mintlayer wallet MCP server (stdio).
 *
 * Runs from the web-gui image with no build step:
 *   docker compose run --rm -T --no-deps web-gui node scripts/mcp-server.mjs
 *
 * Talks directly to wallet-rpc-daemon (same env vars as the web app) and
 * re-reads permissions from the prefs SQLite on every tool call, so changes
 * made in Management → Settings → MCP Server apply immediately.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { METHOD_TIERS, checkMethodAccess } from './mcp-permissions.mjs';

const WALLET_RPC_URL = process.env.WALLET_RPC_URL ?? 'http://localhost:3034';
const WALLET_RPC_USERNAME = process.env.WALLET_RPC_USERNAME ?? '';
const WALLET_RPC_PASSWORD = process.env.WALLET_RPC_PASSWORD ?? '';

// Read at call time (not import) so a fresh env - including a test's temp DB -
// always wins.
function prefsDbPath() {
  return process.env.PREFS_DB_PATH ?? join('/app/prefs', 'mintlayer_prefs.sqlite');
}

// ── Permissions (fresh read per call so panel changes apply immediately) ──────

// Read one pref (JSON value) from the prefs DB. Returns null when the DB is
// missing or the key is absent - callers fail closed.
export function readPref(key, requiredRead = false) {
  let db;
  try {
    db = new DatabaseSync(prefsDbPath(), { readOnly: true });
    const row = db.prepare('SELECT value FROM prefs WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  } catch {
    if (requiredRead) throw new Error('Cannot read the configured spending policy.');
    return null;
  } finally {
    db?.close();
  }
}

export function readPerms() {
  return {
    enabled: readPref('mcp.enabled') === true,
    allowActions: readPref('mcp.allow_actions') === true,
    allowSpend: readPref('mcp.allow_spend') === true,
  };
}

// ── Minimal JSON-RPC client (same wire format as src/lib/wallet-rpc.ts) ───────

let _reqId = 0;

function mlAtoms(value) {
  if (typeof value !== 'string' || !/^\d{1,38}(?:\.\d{1,11})?$/.test(value)) {
    throw new Error('The spending limit requires a plain ML amount with at most 11 decimal places.');
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(11, '0'));
}

function enforceSpendLimit(method, params) {
  if (METHOD_TIERS[method] !== 'spend') return;
  const cap = readPref('mcp.max_send_amount', true);
  if (cap === null || cap === '') return;
  const limit = mlAtoms(String(cap));
  if (limit === 0n) return;
  if (method !== 'address_send') throw new Error('This operation cannot be bounded by the ML send cap.');
  const amount = params?.amount;
  if (!amount || Object.keys(amount).length !== 1) throw new Error('Expected one exact send amount.');
  const atoms = typeof amount.atoms === 'string' && /^\d{1,38}$/.test(amount.atoms)
    ? BigInt(amount.atoms) : mlAtoms(amount.decimal);
  if (atoms > limit) throw new Error(`Amount exceeds the per-transaction cap of ${cap} ML.`);
}

const account = z.number().int().min(0).max(2 ** 31 - 1).describe('Explicit wallet account index (U31)');
const unscopedReads = new Set([
  'node_best_block_height', 'node_chainstate_info', 'node_get_tokens_info', 'wallet_info', 'wallet_best_block',
]);
// Match walletNetwork() in src/lib/wallet-selection.ts in this standalone script.
function walletNetwork() {
  return (process.env.NETWORK || 'mainnet').toLowerCase();
}

const walletId = z.string().regex(/^\S+$/);
const writeTarget = z.object({
  expected_wallet_id: walletId.describe('Reviewed wallet.wallet_id from get_status'),
  expected_network: z.string().regex(/^\S+$/).describe('Reviewed network from get_status'),
});
const walletDirectory = z.object({
  wallet_id: walletId,
  account_names: z.array(z.string().nullable()).min(1),
});

function explicitAccount(method, params) {
  const key = method === 'token_lock_supply' ? 'account_index' : 'account';
  const alias = key === 'account' ? 'account_index' : 'account';
  if (!Object.hasOwn(params, key) || Object.hasOwn(params, alias) || !account.safeParse(params[key]).success) {
    throw new Error(`Provide an explicit U31 account index in "${key}" only.`);
  }
  return params[key];
}

export async function rpcCall(method, params = {}, target) {
  if (Object.hasOwn(params, 'expected_wallet_id') || Object.hasOwn(params, 'expected_network')) {
    throw new Error('Pass expected_wallet_id and expected_network as tool arguments, not inside params.');
  }
  enforceSpendLimit(method, params);
  // Named tools and wallet_rpc share this boundary. Never cache the active directory:
  // wallet_info positions are account indices, including unnamed (null) entries.
  if (Object.hasOwn(METHOD_TIERS, method) && !unscopedReads.has(method)) {
    const index = explicitAccount(method, params);
    if (METHOD_TIERS[method] !== 'read') {
      const reviewed = writeTarget.safeParse(target);
      if (!reviewed.success || reviewed.data.expected_network !== walletNetwork()) {
        throw new Error('Review get_status and provide expected_wallet_id and the configured expected_network.');
      }
      const info = walletDirectory.safeParse(await rpcCall('wallet_info'));
      if (!info.success || info.data.wallet_id !== reviewed.data.expected_wallet_id || index >= info.data.account_names.length) {
        throw new Error('Reviewed wallet or account unavailable. Review get_status again before writing.');
      }
    }
  }
  const auth = Buffer.from(`${WALLET_RPC_USERNAME}:${WALLET_RPC_PASSWORD}`).toString('base64');
  const res = await fetch(WALLET_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++_reqId, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from wallet-rpc-daemon`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

// ── Tool plumbing ─────────────────────────────────────────────────────────────

function deny(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Check every RPC method the tool will use, then run it. */
export async function guarded(methods, fn) {
  const perms = readPerms();
  const needsDirectory = methods.some(method => METHOD_TIERS[method] !== 'read');
  for (const method of needsDirectory ? [...methods, 'wallet_info'] : methods) {
    const err = checkMethodAccess(method, perms);
    if (err) return deny(err);
  }
  try {
    const result = await fn();
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    return deny(`Wallet RPC error: ${err.message}`);
  }
}

/** For composite status tools: individual failures become strings, not errors. */
export async function tolerant(method, params) {
  try {
    return await rpcCall(method, params);
  } catch (err) {
    return `unavailable: ${err.message}`;
  }
}

const server = new McpServer({ name: 'mintlayer-wallet', version: '1.0.0' });

// Capture each tool's handler so it's unit-testable without a live stdio transport.
export const toolHandlers = {};
function registerTool(name, def, handler) {
  toolHandlers[name] = handler;
  server.registerTool(name, def, handler);
}

// ── Read tools ────────────────────────────────────────────────────────────────

registerTool(
  'get_status',
  {
    description:
      'Node height, chainstate/sync info, configured network, wallet info and wallet sync height. ' +
      'Review network, wallet.wallet_id and the account index in wallet.account_names before writing. ' +
      'For per-account staking, use get_staking_overview.',
  },
  () =>
    guarded(
      ['node_best_block_height', 'node_chainstate_info', 'wallet_info', 'wallet_best_block'],
      async () => {
        const [nodeHeight, chainstate, wallet, walletBlock] = await Promise.all([
          tolerant('node_best_block_height', {}),
          tolerant('node_chainstate_info', {}),
          tolerant('wallet_info', {}),
          tolerant('wallet_best_block', {}),
        ]);
        return { network: walletNetwork(), node_height: nodeHeight, chainstate, wallet, wallet_best_block: walletBlock };
      },
    ),
);

registerTool(
  'get_balance',
  {
    description: 'Wallet balance (coins and tokens) for an account.',
    inputSchema: {
      account,
      with_locked: z.enum(['Unlocked', 'Locked', 'Any']).default('Unlocked'),
    },
  },
  ({ account, with_locked }) =>
    guarded(['account_balance'], () =>
      rpcCall('account_balance', { account, utxo_states: ['Confirmed'], with_locked }),
    ),
);

registerTool(
  'list_addresses',
  {
    description: 'List wallet addresses with usage and per-address coin balance.',
    inputSchema: { account, include_change: z.boolean().default(false) },
  },
  ({ account, include_change }) =>
    guarded(['address_show'], () =>
      rpcCall('address_show', { account, include_change_addresses: include_change }),
    ),
);

registerTool(
  'list_transactions',
  {
    description: 'List recent wallet transactions plus pending (unconfirmed) transaction IDs.',
    inputSchema: { account, limit: z.number().int().min(1).max(500).default(50) },
  },
  ({ account, limit }) =>
    guarded(['transaction_list_by_address', 'transaction_list_pending'], async () => {
      const [transactions, pending] = await Promise.all([
        rpcCall('transaction_list_by_address', { account, address: null, limit }),
        rpcCall('transaction_list_pending', { account }),
      ]);
      return { transactions, pending };
    }),
);

registerTool(
  'list_utxos',
  { description: 'List the wallet UTXOs for an account.', inputSchema: { account } },
  ({ account }) => guarded(['account_utxos'], () => rpcCall('account_utxos', { account })),
);

registerTool(
  'get_staking_overview',
  {
    description: 'Staking status, pools, delegations and one page of created blocks, newest first. Pass next_cursor as cursor for older blocks. Restart without a cursor after a chain reorganization.',
    inputSchema: {
      account,
      limit: z.number().int().min(1).max(1000).default(50),
      cursor: z.object({ id: z.string().regex(/^[a-fA-F0-9]{64}$/), height: z.number().int().nonnegative().safe() }).optional(),
    },
  },
  ({ account, limit = 50, cursor }) =>
    guarded(
      ['staking_status', 'staking_list_pools', 'delegation_list_ids', 'staking_list_created_block_ids_paginated'],
      async () => {
        const [status, pools, delegations, createdBlocks] = await Promise.all([
          tolerant('staking_status', { account }),
          tolerant('staking_list_pools', { account }),
          tolerant('delegation_list_ids', { account }),
          tolerant('staking_list_created_block_ids_paginated', { account, limit, cursor }),
        ]);
        return { status, pools, delegations, created_blocks: createdBlocks.blocks ?? createdBlocks, next_cursor: createdBlocks.next_cursor };
      },
    ),
);

registerTool(
  'list_orders',
  {
    description: "List token trading orders: the wallet's own orders, or all active orders on chain.",
    inputSchema: { account, scope: z.enum(['own', 'all']).default('own') },
  },
  ({ account, scope }) =>
    guarded([scope === 'own' ? 'order_list_own' : 'order_list_all_active'], () =>
      scope === 'own'
        ? rpcCall('order_list_own', { account })
        : rpcCall('order_list_all_active', { account, ask_currency: null, give_currency: null }),
    ),
);

// ── Action tools (gated by mcp.allow_actions) ─────────────────────────────────

registerTool(
  'new_address',
  {
    description: 'Generate a new receive address. Requires "Allow wallet actions".',
    inputSchema: { account, ...writeTarget.shape },
  },
  ({ account, ...target }) => guarded(['address_new'], () => rpcCall('address_new', { account }, target)),
);

registerTool(
  'set_staking',
  {
    description: 'Start or stop staking. Requires "Allow wallet actions".',
    inputSchema: { account, ...writeTarget.shape, enabled: z.boolean() },
  },
  ({ account, enabled, ...target }) =>
    guarded([enabled ? 'staking_start' : 'staking_stop'], () =>
      rpcCall(enabled ? 'staking_start' : 'staking_stop', { account }, target),
    ),
);

// ── Spend tools (gated by mcp.allow_spend) ────────────────────────────────────

registerTool(
  'send_coins',
  {
    description:
      'Send ML coins to an address. Moves real funds - requires "Allow fund-moving operations" in the settings panel.',
    inputSchema: {
      account,
      ...writeTarget.shape,
      address: z.string().min(1).describe('Destination address'),
      amount: z.string().regex(/^\d+(\.\d+)?$/).describe('Decimal amount of ML, e.g. "1.5"'),
    },
  },
  ({ account, address, amount, ...target }) =>
    guarded(['address_send'], () =>
      rpcCall('address_send', { account, address, amount: { decimal: amount }, selected_utxos: [], options: {} }, target)),
);

// ── Escape hatch ──────────────────────────────────────────────────────────────

registerTool(
  'wallet_rpc',
  {
    description:
      'Call any permitted wallet JSON-RPC method directly (see wallet-rpc-daemon docs/RPC.md for params). ' +
      'Account-scoped methods require a U31 index in params.account (params.account_index for token_lock_supply). ' +
      'All actions and spend methods require top-level expected_wallet_id and expected_network reviewed via get_status. ' +
      `Available methods and their permission tier: ${Object.entries(METHOD_TIERS)
        .map(([m, t]) => `${m} (${t})`)
        .join(', ')}.`,
    inputSchema: {
      method: z.string().min(1),
      params: z.record(z.string(), z.unknown()).default({}),
      ...writeTarget.partial().shape,
    },
  },
  ({ method, params, ...target }) => guarded([method], () => rpcCall(method, params, target)),
);

// Only connect the stdio transport when run as the entry script - not when
// imported by tests.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await server.connect(new StdioServerTransport());
}
