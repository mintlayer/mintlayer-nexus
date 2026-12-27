/**
 * Wallet RPC client - server-side only.
 *
 * Method names and parameter shapes are taken directly from the daemon's own
 * generated docs at wallet-rpc-daemon/docs/RPC.md.
 */

import { getDaemonWalletPath } from './paths';

/** Canonical wallet-rpc-daemon URL construction (http), shared by all callers. */
export function getWalletRpcHttpUrl(): string {
  return process.env.WALLET_RPC_URL ?? 'http://localhost:3034';
}

/** WebSocket form of the daemon URL (ws(s)://) - used by SSE/WebSocket bridges. */
export function getWalletRpcWsUrl(): string {
  return getWalletRpcHttpUrl().replace(/^http/, 'ws');
}

/**
 * Per-request timeout in ms. 0 disables the timeout (long-running calls like
 * wallet_recover). Override via WALLET_RPC_TIMEOUT_MS.
 */
export function getWalletRpcTimeoutMs(): number {
  // Empty/whitespace values (a common .env/compose accident) must fall back
  // to the default rather than parse as 0 = "timeout disabled" for every
  // call. An explicit "0" stays the intentional disable.
  const text = (process.env.WALLET_RPC_TIMEOUT_MS ?? '').trim();
  if (text === '') return 30_000;
  const raw = Number(text);
  return Number.isFinite(raw) && raw >= 0 ? raw : 30_000;
}

const WALLET_RPC_USERNAME =
  process.env.WALLET_RPC_USERNAME ?? '';

const WALLET_RPC_PASSWORD =
  process.env.WALLET_RPC_PASSWORD ?? '';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WalletBalance {
  coins: { atoms: string; decimal: string };
  tokens: Record<string, { atoms: string; decimal: string }>;
}

export interface AddressEntry {
  address: string;
  index: string;
  purpose: 'Receive' | 'Change';
  used: boolean;
  coins: { atoms: string; decimal: string };
}

export interface BlockInfo {
  id: string;
  height: number;
}

export interface ChainstateInfo {
  best_block_height: number;
  best_block_id: string;
  best_block_timestamp: { timestamp: number };
  median_time: { timestamp: number };
  is_initial_block_download: boolean;
}

export interface CreateWalletResult {
  mnemonic:
    | { type: 'NewlyGenerated'; content: { mnemonic: string } }
    | { type: 'UserProvided' };
}

export interface WalletInfo {
  wallet_id: string;
  account_names: (string | null)[];
}

export type StakingStatus = 'Staking' | 'NotStaking';

// ── Core JSON-RPC call ────────────────────────────────────────────────────────

let _reqId = 0;

export interface RpcCallOptions {
  /** Abort the request after this many ms. 0 disables the timeout. */
  timeoutMs?: number;
}

export async function rpcCall<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  opts: RpcCallOptions = {},
): Promise<T> {
  // Core account indices are U31. Reject omitted wrapper arguments before
  // JSON serialization can silently discard an undefined account field.
  for (const key of ['account', 'account_index']) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const index = params[key];
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 2 ** 31) {
      throw new RangeError('An explicit wallet account is required.');
    }
  }
  const id = ++_reqId;
  const auth = Buffer.from(`${WALLET_RPC_USERNAME}:${WALLET_RPC_PASSWORD}`).toString('base64');
  const url = getWalletRpcHttpUrl();
  const timeoutMs = opts.timeoutMs ?? getWalletRpcTimeoutMs();

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (err) {
    throw new WalletRpcError(
      `Cannot reach wallet-rpc-daemon at ${url}: ${(err as Error).message}`,
      -32000,
    );
  }

  if (!res.ok) {
    throw new WalletRpcError(
      `HTTP ${res.status} ${res.statusText} from wallet-rpc-daemon`,
      res.status,
    );
  }

  let body: { result?: T; error?: { code: number; message: string } };
  try {
    body = await res.json();
  } catch (err) {
    throw new WalletRpcError(
      `Invalid JSON response from wallet-rpc-daemon: ${(err as Error).message}`,
      -32001,
    );
  }

  if (body.error) {
    throw new WalletRpcError(body.error.message, body.error.code);
  }

  return body.result as T;
}

export class WalletRpcError extends Error {
  constructor(
    message: string,
    public readonly code: number,
  ) {
    super(message);
    this.name = 'WalletRpcError';
  }
}

// ── Wallet management ─────────────────────────────────────────────────────────

export function isWalletRpcTimeoutError(err: unknown): boolean {
  return (
    err instanceof WalletRpcError &&
    err.code === -32000 &&
    /timeout|aborted/i.test(err.message)
  );
}

export async function walletInfo(opts?: RpcCallOptions): Promise<WalletInfo> {
  return opts ? rpcCall<WalletInfo>('wallet_info', {}, opts) : rpcCall<WalletInfo>('wallet_info', {});
}

/**
 * Open an existing wallet file.
 * `path` is the full path inside the container, e.g. /home/mintlayer/wallet
 */
export async function openWallet(path: string, password?: string) {
  return rpcCall('wallet_open', {
    path,
    password: password ?? null,
    force_migrate_wallet_type: null,
    hardware_wallet: null,
  });
}

export type WalletOpenResult =
  | { status: 'ok' }
  | { status: 'needs_password' }
  | { status: 'not_found' }
  // `error` preserves the thrown value (usually a WalletRpcError) so API
  // routes can apply code-based redaction instead of guessing from text.
  | { status: 'error'; message: string; error?: unknown };

/**
 * Returns true if the error indicates no wallet is currently open.
 * Used to gate auto-open attempts so we don't loop on unrelated errors.
 */
export function isWalletNotOpenError(err: unknown): boolean {
  const msg = ((err as Error)?.message ?? '').toLowerCase();
  return (
    msg.includes('no wallet') ||
    msg.includes('wallet is not open') ||
    msg.includes('wallet not open') ||
    msg.includes('wallet not loaded')
  );
}

/**
 * Probe the wallet file to decide whether the UI must render the password
 * modal instead of the auto-open screen (encrypted wallet, needs_password).
 * Non-destructive from the UI's perspective: an unencrypted wallet is simply
 * auto-opened, mirroring what POST /api/wallet-open would do.
 */
export async function walletNeedsPassword(
  walletPath = getDaemonWalletPath(),
): Promise<boolean> {
  const result = await ensureWalletOpen(walletPath);
  return result.status === 'needs_password';
}

/**
 * Attempt to auto-open the configured daemon wallet file (default /home/mintlayer/mintlayer.wallet).
 * Only call this after confirming the error is a wallet-not-open error
 * (use isWalletNotOpenError first) - otherwise you risk redirect loops.
 * Logs all outcomes to the server console for diagnostics.
 */
export async function ensureWalletOpen(walletPath = getDaemonWalletPath()): Promise<WalletOpenResult> {
  try {
    await openWallet(walletPath);
    console.log(`[wallet] auto-opened ${walletPath}`);
    return { status: 'ok' };
  } catch (err) {
    const msg = (err as Error).message;
    const lower = msg.toLowerCase();
    if (lower.includes('password') || lower.includes('passphrase') || lower.includes('encrypted')) {
      console.log(`[wallet] auto-open: wallet is encrypted, password required (${walletPath})`);
      return { status: 'needs_password' };
    }
    if (lower.includes('not found') || lower.includes('no such file') || lower.includes('does not exist')) {
      console.log(`[wallet] auto-open: wallet file not found at ${walletPath}`);
      return { status: 'not_found' };
    }
    console.error(`[wallet] auto-open failed for ${walletPath}: ${msg}`);
    return { status: 'error', message: msg, error: err };
  }
}

/**
 * Create a new wallet file.
 * `path` is the full path inside the container, e.g. /home/mintlayer/wallet
 */
export async function createWallet(
  path: string,
  storeSeedPhrase: boolean = true,
  mnemonic?: string,
  passphrase?: string,
): Promise<CreateWalletResult> {
  return rpcCall<CreateWalletResult>('wallet_create', {
    path,
    store_seed_phrase: storeSeedPhrase,
    mnemonic: mnemonic ?? null,
    passphrase: passphrase ?? null,
    hardware_wallet: null,
  });
}

/**
 * Recover an existing wallet from a mnemonic by scanning the full blockchain.
 * Blocks until the scan completes - can take many minutes on mainnet.
 */
export async function recoverWallet(
  path: string,
  mnemonic: string,
  storeSeedPhrase: boolean = true,
  passphrase?: string,
): Promise<CreateWalletResult> {
  // Recovery scans the full blockchain and can run for many minutes - opt out
  // of the default RPC timeout for this call.
  return rpcCall<CreateWalletResult>('wallet_recover', {
    path,
    store_seed_phrase: storeSeedPhrase,
    mnemonic,
    passphrase: passphrase ?? null,
    hardware_wallet: null,
  }, { timeoutMs: 0 });
}

// ── Sync / node info ──────────────────────────────────────────────────────────

/** Wallet's view of the best block (reflects wallet sync state). */
export async function walletBestBlock(opts?: RpcCallOptions): Promise<BlockInfo> {
  return opts ? rpcCall<BlockInfo>('wallet_best_block', {}, opts) : rpcCall<BlockInfo>('wallet_best_block', {});
}

/** Raw node best-block height (reflects node sync state). */
export async function nodeBestBlockHeight(): Promise<number> {
  return rpcCall<number>('node_best_block_height', {});
}

/** Node chainstate info - includes is_initial_block_download for sync status. */
export async function nodeChainstateInfo(): Promise<ChainstateInfo> {
  return rpcCall<ChainstateInfo>('node_chainstate_info', {});
}

/** Number of peers currently connected to the node. */
export async function nodePeerCount(): Promise<number> {
  return rpcCall<number>('node_peer_count', {});
}

/** Node software version string. */
export async function nodeVersion(): Promise<string> {
  return rpcCall<{ version: string }>('node_version', {}).then(r => r.version);
}

// ── Account ───────────────────────────────────────────────────────────────────

export async function getBalance(account: number, withLocked: 'Unlocked' | 'Locked' | 'Any' = 'Unlocked'): Promise<WalletBalance> {
  return rpcCall<WalletBalance>('account_balance', {
    account,
    utxo_states: ['Confirmed'],
    with_locked: withLocked,
  });
}

// ── Addresses ─────────────────────────────────────────────────────────────────

export async function newAddress(account: number): Promise<{ address: string; index: string }> {
  return rpcCall('address_new', { account });
}

export async function showAddresses(
  account: number,
  includeChangeAddresses = false,
): Promise<AddressEntry[]> {
  return rpcCall<AddressEntry[]>('address_show', {
    account,
    include_change_addresses: includeChangeAddresses,
  });
}

// ── Transactions ──────────────────────────────────────────────────────────────

export async function sendToAddress(
  address: string,
  amount: string,
  account: number,
): Promise<{ tx_id: string }> {
  return rpcCall('address_send', {
    account,
    address,
    amount: { decimal: amount },
    selected_utxos: [],
    options: {},
  });
}

export interface SweepResult {
  tx_id: string;
  fees: { coins: { decimal: string }; tokens: Record<string, { decimal: string }> };
  broadcasted: boolean;
}

export async function sweepSpendable(
  destinationAddress: string,
  fromAddresses: string[],
  account: number,
): Promise<SweepResult> {
  if (fromAddresses.length === 0) throw new Error('Select at least one source address.');
  return rpcCall('address_sweep_spendable', {
    account,
    destination_address: destinationAddress,
    from_addresses: fromAddresses,
    all: false,
    options: {},
  });
}

// ── Staking ───────────────────────────────────────────────────────────────────

export interface PoolInfo {
  pool_id: string;
  /** Core returns the current staker balance (original pledge plus staker rewards). */
  pledge: { atoms: string; decimal: string };
  balance: { atoms: string; decimal: string };
  height: number;
  block_timestamp: { timestamp: number };
  vrf_public_key: string;
  decommission_key: string;
  staker: string;
  margin_ratio_per_thousand: string;
  cost_per_block: { atoms: string; decimal: string };
}

export interface CreatedBlock {
  id: string;
  height: number;
  pool_id: string;
}

export interface DelegationInfo {
  delegation_id: string;
  pool_id: string;
  balance: { atoms: string; decimal: string };
}

export interface TxResult {
  tx_id: string;
  broadcasted: boolean;
  fees: { coins: { atoms: string; decimal: string } };
}

export async function getStakingStatus(account: number): Promise<StakingStatus> {
  return rpcCall<StakingStatus>('staking_status', { account });
}

export async function startStaking(account: number): Promise<void> {
  return rpcCall('staking_start', { account });
}

export async function stopStaking(account: number): Promise<void> {
  return rpcCall('staking_stop', { account });
}

export async function listPools(account: number): Promise<PoolInfo[]> {
  return rpcCall<PoolInfo[]>('staking_list_pools', { account });
}

export async function listDecommissionablePools(account: number): Promise<PoolInfo[]> {
  return rpcCall<PoolInfo[]>('staking_list_owned_pools_for_decommission', { account });
}

export type BlockCursor = Pick<CreatedBlock, 'id' | 'height'>;
export interface CreatedBlocksPage {
  blocks: CreatedBlock[];
  next_cursor?: BlockCursor;
  restarted?: boolean;
}

export async function listCreatedBlocksPage(account: number, limit = 50, cursor?: BlockCursor): Promise<CreatedBlocksPage> {
  const read = (after?: BlockCursor) => rpcCall<CreatedBlocksPage>(
    'staking_list_created_block_ids_paginated', { account, limit, cursor: after },
  );
  try {
    return await read(cursor);
  } catch (err) {
    // A reorg can remove the cursor block. Restart once, never fetch the full history.
    if (!cursor || !(err instanceof WalletRpcError) || err.code !== -32602) throw err;
    return { ...await read(), restarted: true };
  }
}

export async function listDelegations(account: number): Promise<DelegationInfo[]> {
  return rpcCall<DelegationInfo[]>('delegation_list_ids', { account });
}

// ── Tokens ────────────────────────────────────────────────────────────────────

export type TokenCurrency =
  | { type: 'Coin'; content: { amount: { atoms: string; decimal: string } } }
  | { type: 'Token'; content: { id: string; amount: { atoms: string; decimal: string } } };

export interface OrderInfo {
  order_id: string;
  initially_asked: TokenCurrency;
  initially_given: TokenCurrency;
  existing_order_data: {
    ask_balance: { atoms: string; decimal: string };
    give_balance: { atoms: string; decimal: string };
    creation_timestamp: { timestamp: number };
    is_frozen: boolean;
  } | null;
  is_marked_as_frozen_in_wallet: boolean;
  is_marked_as_concluded_in_wallet: boolean;
}

export type TokenInfo =
  | {
      type: 'FungibleToken';
      content: {
        token_id: string;
        token_ticker: { text: string | null; hex: string };
        number_of_decimals: number;
        metadata_uri: { text: string | null; hex: string };
        circulating_supply: { atoms: string };
        total_supply:
          | { type: 'Fixed'; content: { atoms: string } }
          | { type: 'Lockable' }
          | { type: 'Unlimited' };
        is_locked: boolean;
        frozen: { type: 'NotFrozen' } | { type: 'Frozen'; content: { is_unfreezable: boolean } };
        authority: string;
      };
    }
  | {
      type: 'NonFungibleToken';
      content: {
        token_id: string;
        creation_tx_id: string;
        creation_block_id: string;
        metadata: {
          creator: string | null;
          name: { text: string | null; hex: string };
          description: { text: string | null; hex: string };
          ticker: { text: string | null; hex: string };
          icon_uri: { text: string | null; hex: string } | null;
          media_uri: { text: string | null; hex: string } | null;
          media_hash: string;
        };
      };
    };

export { hexToText } from '@/lib/token-utils';

export async function getTokensInfo(tokenIds: string[]): Promise<(TokenInfo | null)[]> {
  return rpcCall<(TokenInfo | null)[]>('node_get_tokens_info', { token_ids: tokenIds });
}

export async function listOwnOrders(account: number): Promise<OrderInfo[]> {
  return rpcCall<OrderInfo[]>('order_list_own', { account });
}

export async function listAllActiveOrders(
  account: number,
  askCurrency: { type: 'Coin' } | { type: 'Token'; content: string } | null = null,
  giveCurrency: { type: 'Coin' } | { type: 'Token'; content: string } | null = null,
): Promise<OrderInfo[]> {
  return rpcCall<OrderInfo[]>('order_list_all_active', {
    account,
    ask_currency: askCurrency,
    give_currency: giveCurrency,
  });
}

export async function createPool(
  account: number,
  amount: string,
  costPerBlock: string,
  marginRatioPerThousand: string,
  decommissionAddress: string,
): Promise<TxResult> {
  return rpcCall<TxResult>('staking_create_pool', {
    account,
    amount: { decimal: amount },
    cost_per_block: { decimal: costPerBlock },
    margin_ratio_per_thousand: marginRatioPerThousand,
    decommission_address: decommissionAddress,
    staker_address: null,
    vrf_public_key: null,
    options: {},
  });
}

export async function decommissionPool(
  account: number,
  poolId: string,
): Promise<TxResult> {
  return rpcCall<TxResult>('staking_decommission_pool', {
    account,
    pool_id: poolId,
    output_address: null,
    options: {},
  });
}

// ── Delegations ───────────────────────────────────────────────────────────────

export interface CreateDelegationResult extends TxResult {
  delegation_id: string;
}

/** Create a new delegation to a pool. `ownerAddress` receives withdrawn funds. */
export async function createDelegation(
  account: number,
  poolId: string,
  ownerAddress: string,
): Promise<CreateDelegationResult> {
  return rpcCall<CreateDelegationResult>('delegation_create', {
    account,
    pool_id: poolId,
    address: ownerAddress,
    options: {},
  });
}

/** Stake more coins into an existing delegation. */
export async function delegationStake(
  account: number,
  delegationId: string,
  amount: string,
): Promise<TxResult> {
  return rpcCall<TxResult>('delegation_stake', {
    account,
    delegation_id: delegationId,
    amount: { decimal: amount },
    options: {},
  });
}

/** Withdraw coins from a delegation to a wallet address. */
export async function delegationWithdraw(
  account: number,
  delegationId: string,
  amount: string,
  destinationAddress: string,
): Promise<TxResult> {
  return rpcCall<TxResult>('delegation_withdraw', {
    account,
    delegation_id: delegationId,
    amount: { decimal: amount },
    address: destinationAddress,
    options: {},
  });
}

/** Sweep all coins out of a delegation to a wallet address. */
export async function sweepDelegation(
  account: number,
  delegationId: string,
  destinationAddress: string,
): Promise<TxResult> {
  return rpcCall<TxResult>('staking_sweep_delegation', {
    account,
    delegation_id: delegationId,
    destination_address: destinationAddress,
    options: {},
  });
}

// ── Wallet settings ───────────────────────────────────────────────────────────

export interface SeedPhraseResult {
  seed_phrase: string[];
  passphrase: string | null;
}

export async function walletShowSeedPhrase(): Promise<SeedPhraseResult | null> {
  return rpcCall<SeedPhraseResult | null>('wallet_show_seed_phrase', {});
}

export async function walletLockPrivateKeys(): Promise<void> {
  return rpcCall('wallet_lock_private_keys', {});
}

export async function walletUnlockPrivateKeys(password: string): Promise<void> {
  return rpcCall('wallet_unlock_private_keys', { password });
}

export async function walletClose(): Promise<void> {
  return rpcCall('wallet_close', {});
}

export async function walletSetLookaheadSize(lookaheadSize: number): Promise<void> {
  return rpcCall('wallet_set_lookahead_size', {
    lookahead_size: lookaheadSize,
    i_know_what_i_am_doing: true,
  });
}

// ── Transactions ──────────────────────────────────────────────────────────────

export interface TransactionInfo {
  id: string;
  height: number;
  timestamp: { timestamp: number };
}

export async function listTransactions(
  account: number,
  limit = 50,
): Promise<TransactionInfo[]> {
  return rpcCall<TransactionInfo[]>('transaction_list_by_address', {
    account,
    address: null,
    limit,
  });
}

export async function listPendingTransactions(account: number): Promise<string[]> {
  return rpcCall<string[]>('transaction_list_pending', { account });
}

/** Returns the hex-encoded signed transaction bytes for a given transaction ID. */
export async function getTransactionSignedRaw(
  txId: string,
  account: number,
): Promise<string | null> {
  return rpcCall<string | null>('transaction_get_signed_raw', {
    account,
    transaction_id: txId,
  });
}

// ── UTXOs ─────────────────────────────────────────────────────────────────────

export type UtxoValue =
  | { type: 'Coin'; content: { amount: { atoms: string; decimal: string } } }
  | { type: 'Token'; content: { id: string; amount: { atoms: string; decimal: string } } };

export type UtxoOutput =
  | { type: 'Transfer'; content: { value: UtxoValue; destination: string } }
  | {
      type: 'LockThenTransfer';
      content: {
        value: UtxoValue;
        destination: string;
        timelock:
          | { type: 'UntilHeight'; content: number }
          | { type: 'UntilTime'; content: { timestamp: number } };
      };
    }
  | { type: string; content: unknown };

export type UtxoOutpoint =
  | { source_id: { type: 'Transaction'; content: { tx_id: string } }; index: number }
  | { source_id: { type: 'BlockReward'; content: { block_id: string } }; index: number };

export interface UtxoEntry {
  outpoint: UtxoOutpoint;
  output: UtxoOutput;
}

export async function listUtxos(account: number): Promise<UtxoEntry[]> {
  return rpcCall<UtxoEntry[]>('account_utxos', { account });
}
