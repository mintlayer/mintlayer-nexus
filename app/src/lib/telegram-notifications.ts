/**
 * telegram-notifications.ts - Wallet event detection and notification dispatch.
 *
 * Polls wallet and node state every POLL_INTERVAL_MS. On each tick it compares
 * the current state against the last known state and fires Telegram messages
 * for the events the user has enabled.
 *
 * Events tracked:
 *   received   - Balance increased (new incoming funds)
 *   confirmed  - New transaction(s) appeared in the confirmed list
 *   staking    - New blocks created by our pools (= staking reward earned)
 *   sync       - Wallet sync state changed (fell behind / caught up)
 *   offline    - Node/wallet RPC became unreachable or came back
 *   large_send - Outgoing amount exceeded the configured threshold
 */

import { getPref } from './prefs-db';
import { selectedWallet, walletNetwork, withWalletRead, WalletBusy, SelectionRequired } from './wallet-selection';
import { sendTelegramMessage } from './telegram';
import {
  getBalance,
  walletBestBlock,
  walletInfo,
  nodeBestBlockHeight,
  listCreatedBlocksPage,
  type CreatedBlocksPage,
  listTransactions,
  WalletRpcError,
} from './wallet-rpc';

// ── Config ─────────────────────────────────────────────────────────────────────

export const POLL_INTERVAL_MS = 30_000;

// Number of consecutive RPC failures before we consider the node offline
const OFFLINE_THRESHOLD = 3;
// Blocks behind threshold to trigger a "wallet syncing" notification
const SYNC_BEHIND_THRESHOLD = 10;

// ── State ──────────────────────────────────────────────────────────────────────

export interface NotificationState {
  walletKey?: string;
  initialized:          boolean;
  lastBalanceAtoms:     bigint;
  lastNodeHeight:       number;
  lastWalletHeight:     number;
  lastCreatedHeight: number | null;
  lastTxIds:            Set<string> | null;
  nodeOnline:           boolean;
  rpcFailures:          number;
  walletWasBehind:      boolean;
}

export function freshState(): NotificationState {
  return {
    initialized:           false,
    lastBalanceAtoms:      0n,
    lastNodeHeight:        0,
    lastWalletHeight:      0,
    lastCreatedHeight:     null,
    lastTxIds:             null,
    nodeOnline:            true,
    rpcFailures:           0,
    walletWasBehind:       false,
  };
}

// ── Notification preference helpers ───────────────────────────────────────────

function notifEnabled(key: string, defaultOn: boolean): boolean {
  const val = getPref<boolean>(`telegram.notify.${key}`);
  return val === null ? defaultOn : val;
}

// ── Main poll tick ─────────────────────────────────────────────────────────────

/**
 * Run a single notification poll. Mutates `state` in place.
 * Call this repeatedly on a timer.
 */
export async function pollNotifications(
  botToken: string,
  chatId: string,
  state: NotificationState,
): Promise<void> {
  let balanceAtoms = 0n;
  let nodeHeight   = 0;
  let walletHeight = 0;
  let history: CreatedBlocksPage | null;
  let txIds: Set<string> | null;

  // ── Fetch current state ────────────────────────────────────────────────────
  try {
    const snapshot = await withWalletRead(async () => {
      const id = selectedWallet().id;
      if (!id || (await walletInfo()).wallet_id !== id) return null;
      const values = await Promise.all([
        getBalance(0, 'Any'),
        walletBestBlock(),
        nodeBestBlockHeight(),
        listCreatedBlocksPage(0, 100).catch(() => null),
        listTransactions(0, 20).catch(() => null),
      ]);
      return { key: `${walletNetwork()}:${id}`, values };
    });
    if (!snapshot) return;
    if (state.walletKey !== snapshot.key) Object.assign(state, freshState(), { walletKey: snapshot.key });
    const [bal, walletBlock, nh, blocks, txList] = snapshot.values;

    balanceAtoms      = BigInt(bal.coins.atoms);
    nodeHeight        = nh;
    walletHeight      = walletBlock.height;
    history = blocks;
    txIds             = txList ? new Set(txList.map(t => t.id)) : null;

    // Node is reachable - reset failure counter
    if (!state.nodeOnline && state.rpcFailures >= OFFLINE_THRESHOLD) {
      await maybeNotify(botToken, chatId, 'offline',
        '🟢 <b>Node is back online</b>\n\nWallet RPC is reachable again.', true);
    }
    state.rpcFailures = 0;
    state.nodeOnline  = true;
  } catch (err) {
    if (err instanceof WalletBusy || err instanceof SelectionRequired) return;
    state.rpcFailures += 1;

    if (state.rpcFailures === OFFLINE_THRESHOLD) {
      const msg = err instanceof WalletRpcError ? err.message : String(err);
      await maybeNotify(botToken, chatId, 'offline',
        `🔴 <b>Node appears offline</b>\n\n${escapeHtml(msg)}`, true);
      state.nodeOnline = false;
    }
    // Don't update state further - we have no fresh data
    return;
  }

  // ── First run: initialise baseline without firing events ───────────────────
  if (!state.initialized) {
    state.lastBalanceAtoms      = balanceAtoms;
    state.lastNodeHeight        = nodeHeight;
    state.lastWalletHeight      = walletHeight;
    state.lastCreatedHeight = history ? history.blocks[0]?.height ?? -1 : null;
    state.lastTxIds             = txIds;
    state.walletWasBehind       = nodeHeight - walletHeight > SYNC_BEHIND_THRESHOLD;
    state.initialized           = true;
    return;
  }

  // ── Staking: new blocks created → reward earned ────────────────────────────
  // A full first page keeps the same length as new blocks arrive.
  const previousHeight = state.lastCreatedHeight;
  const newBlocks = history && previousHeight !== null
    ? history.blocks.filter(block => block.height > previousHeight).length : null;
  const truncated = history?.next_cursor && newBlocks === history.blocks.length;
  if (newBlocks !== null && newBlocks > 0 && notifEnabled('staking', true)) {
    // Balance movement in the same tick can be block rewards, an incoming
    // deposit, or both - attribute honestly instead of claiming "reward".
    const balanceDiff = balanceAtoms - state.lastBalanceAtoms;
    const balanceNote = balanceDiff > 0n
      ? `\nBalance: <code>+${formatAtoms(balanceDiff)} ML</code> (block rewards and/or incoming deposits).`
      : '';
    await maybeNotify(botToken, chatId, 'staking',
      `🏆 <b>Your pool created ${truncated ? 'at least ' : ''}${newBlocks} new block${newBlocks > 1 ? 's' : ''}.</b>` +
      balanceNote, true);
  }

  // ── Balance changes ────────────────────────────────────────────────────────
  const balanceDiff = balanceAtoms - state.lastBalanceAtoms;

  let receivedAnnouncedThisTick = false;
  if (balanceDiff > 0n) {
    // Balance increased
    if (!newBlocks || !notifEnabled('staking', true)) {
      const title = newBlocks === 0 ? 'Incoming transaction' : 'Balance increased (payment or staking reward)';
      const diffDecimal = formatAtoms(balanceDiff);
      // getBalance counts confirmed coins only, so "received" fires on the
      // same tick the transaction confirms - suppress the generic confirmed
      // ping below or every deposit notifies twice.
      receivedAnnouncedThisTick = notifEnabled('received', true);
      await maybeNotify(botToken, chatId, 'received',
        `📨 <b>${title}</b>\n\n` +
        `Received: <code>+${diffDecimal} ML</code>\n` +
        `New balance: <code>${formatAtoms(balanceAtoms)} ML</code>`, true);
    }
    // (Staking block news handled above, incl. same-tick deposits)
  } else if (balanceDiff < 0n) {
    // Balance decreased - outgoing transaction
    const diffDecimal = formatAtoms(-balanceDiff);
    const thresholdStr = getPref<string>('telegram.notify.large_send_threshold') ?? '100';
    const threshold = parseFloat(thresholdStr) || 100;
    const diffFloat = Number(-balanceDiff) / 1e11;

    if (diffFloat >= threshold) {
      await maybeNotify(botToken, chatId, 'large_send',
        `🚨 <b>Large send executed</b>\n\n` +
        `Amount: <code>-${diffDecimal} ML</code>\n` +
        `New balance: <code>${formatAtoms(balanceAtoms)} ML</code>`, false);
    }
  }

  // ── New confirmed transactions ─────────────────────────────────────────────
  const previous = state.lastTxIds;
  const newTxIds = txIds && previous ? [...txIds].filter(id => !previous.has(id)) : [];
  if (newTxIds.length > 0 && !receivedAnnouncedThisTick) {
    // Only notify if we had a previous snapshot (avoids spam on first real run);
    // skip when the incoming-payment message already covered these confirms.
    await maybeNotify(botToken, chatId, 'confirmed',
      `✅ <b>${newTxIds.length} transaction${newTxIds.length > 1 ? 's' : ''} confirmed</b>`, true);
  }

  // ── Sync state changes ─────────────────────────────────────────────────────
  const nowBehind = nodeHeight - walletHeight > SYNC_BEHIND_THRESHOLD;

  if (nowBehind && !state.walletWasBehind && nodeHeight > 0) {
    await maybeNotify(botToken, chatId, 'sync',
      `🔄 <b>Wallet is syncing</b>\n\n` +
      `Wallet: ${walletHeight.toLocaleString()} / Node: ${nodeHeight.toLocaleString()}\n` +
      `(${nodeHeight - walletHeight} blocks behind)`, true);
  } else if (!nowBehind && state.walletWasBehind) {
    await maybeNotify(botToken, chatId, 'sync',
      `✅ <b>Wallet sync complete</b>\n\nFully synced at height ${nodeHeight.toLocaleString()}.`, true);
  }

  // ── Update state ───────────────────────────────────────────────────────────
  state.lastBalanceAtoms      = balanceAtoms;
  state.lastNodeHeight        = nodeHeight;
  state.lastWalletHeight      = walletHeight;
  if (history) state.lastCreatedHeight = history.blocks[0]?.height ?? -1;
  if (txIds !== null) state.lastTxIds = txIds;
  state.walletWasBehind       = nowBehind;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Escape text for Telegram HTML parse_mode (raw daemon errors can contain <>&). */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function maybeNotify(
  botToken: string,
  chatId: string,
  prefKey: string,
  text: string,
  defaultOn: boolean,
): Promise<void> {
  if (!notifEnabled(prefKey, defaultOn)) return;
  try {
    const globalEvent = prefKey === 'offline' || prefKey === 'sync';
    await sendTelegramMessage(botToken, chatId, globalEvent ? text : `${text}\nAccount 0`);
  } catch (err) {
    console.error(`[telegram-notifications] failed to send "${prefKey}" notification:`, err);
  }
}

/** Convert atoms (bigint) to a decimal ML string with up to 8 decimal places. */
function formatAtoms(atoms: bigint): string {
  const ATOMS_PER_ML = 100_000_000_000n; // 1e11
  const whole = atoms / ATOMS_PER_ML;
  const frac  = atoms % ATOMS_PER_ML;

  if (frac === 0n) return whole.toLocaleString();

  const fracStr = frac.toString().padStart(11, '0').replace(/0+$/, '');
  return `${whole.toLocaleString()}.${fracStr}`;
}
