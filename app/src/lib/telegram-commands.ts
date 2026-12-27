/**
 * telegram-commands.ts - Bot command handlers.
 *
 * Read-only commands run in chat. Staking changes require approval in Nexus;
 * the bot never accepts a wallet authenticator code.
 *
 * Security: every incoming update is validated against the configured chat ID
 * before any handler is invoked. Unknown senders receive no reply.
 */

import QRCode from 'qrcode';
import type { TelegramUpdate } from './telegram';
import { sendTelegramMessage, sendTelegramPhoto, deleteTelegramMessage } from './telegram';
import { getPref } from './prefs-db';
import { withWalletLifecycle, selectedWallet, verifySelectedWallet, walletNetwork } from './wallet-selection';
import { accountContext, accountTarget } from './accounts';
import { requestStakingChange } from './telegram-controls';
import { escapeHtml } from './telegram-notifications';
import {
  getBalance,
  walletBestBlock,
  nodeBestBlockHeight,
  newAddress,
  walletInfo,
  getStakingStatus,
  listPools,
  listDelegations,
  nodeChainstateInfo,
  WalletRpcError,
} from './wallet-rpc';

// ── Update router ──────────────────────────────────────────────────────────────

export async function handleUpdate(
  update: TelegramUpdate,
  botToken: string,
  allowedChatId: string,
): Promise<void> {
  const msg = update.message;
  if (!msg?.text) return;

  // Security: only respond to the configured chat ID
  if (String(msg.chat.id) !== allowedChatId) {
    console.warn(`[telegram-bot] ignoring message from unauthorized chat ${msg.chat.id}`);
    return;
  }

  const text = msg.text.trim();
  if (!text.startsWith('/')) return;

  // Strip optional @BotName suffix (e.g. /balance@mybot → /balance)
  const parts = text.split(/\s+/);
  const cmd   = parts[0].toLowerCase().replace(/@\S+$/, '');
  const args  = parts.slice(1);

  try {
    switch (cmd) {
      case '/balance': await cmdBalance(botToken, allowedChatId); break;
      case '/sync':    await cmdSync(botToken, allowedChatId); break;
      case '/address': await cmdAddress(botToken, allowedChatId, args); break;
      case '/status':  await cmdStatus(botToken, allowedChatId); break;
      case '/staking': await cmdStaking(botToken, allowedChatId, args, msg.message_id); break;
      case '/start':
      case '/help':    await cmdHelp(botToken, allowedChatId); break;
      default:
        await sendTelegramMessage(
          botToken, allowedChatId,
          '❓ Unknown command. Use /help to see available commands.',
        );
    }
  } catch (err) {
    // Escape before HTML parse_mode - raw daemon errors can contain <, >, &
    // which would make Telegram reject the message (400) and lose the alert.
    const raw = err instanceof WalletRpcError ? err.message : String(err);
    const msg = raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await sendTelegramMessage(botToken, allowedChatId, `⚠️ Error: ${msg}`).catch(() => {});
  }
}

// ── /help ──────────────────────────────────────────────────────────────────────

async function cmdHelp(botToken: string, chatId: string): Promise<void> {
  await sendTelegramMessage(botToken, chatId, [
    '🤖 <b>Mintlayer Nexus Bot</b>',
    '',
    'Balance, addresses and staking always use account 0.',
    '',
    '<b>Commands:</b>',
    '/balance - Current balance',
    '/sync - Sync status and block heights',
    '/address 0 - Generate a fresh receive address for account 0 (with QR)',
    '/status - Overall node &amp; wallet health',
    '/staking - Staking status and pools',
    '',
    '<b>Requests</b> (approve in Nexus, never send a code here):',
    '/staking on 0 - Request staking start for account 0',
    '/staking off 0 - Request staking stop for account 0',
    '/help - Show this message',
  ].join('\n'));
}

// ── /balance ───────────────────────────────────────────────────────────────────

async function cmdBalance(botToken: string, chatId: string): Promise<void> {
  const bal = await getBalance(0, 'Any');

  const lines: string[] = ['💰 <b>Account 0 Balance</b>', ''];
  lines.push(`ML: <code>${bal.coins.decimal}</code>`);

  const tokens = Object.entries(bal.tokens);
  if (tokens.length > 0) {
    lines.push('');
    lines.push('<i>Tokens:</i>');
    for (const [tokenId, amount] of tokens) {
      lines.push(`• <code>${escapeHtml(tokenId.slice(0, 16))}…</code>: ${amount.decimal}`);
    }
  }

  await sendTelegramMessage(botToken, chatId, lines.join('\n'));
}

// ── /sync ──────────────────────────────────────────────────────────────────────

async function cmdSync(botToken: string, chatId: string): Promise<void> {
  const [walletBlock, nodeHeight, chainstate] = await Promise.all([
    walletBestBlock(),
    nodeBestBlockHeight(),
    nodeChainstateInfo(),
  ]);

  const walletH  = walletBlock.height;
  const behind   = nodeHeight - walletH;
  const ibd      = chainstate.is_initial_block_download;
  const pct      = nodeHeight > 0 ? ((walletH / nodeHeight) * 100).toFixed(1) : '0.0';

  let statusLine: string;
  if (ibd) {
    statusLine = `⏳ Node is syncing (IBD) - ${pct}%`;
  } else if (behind <= 2) {
    statusLine = `✅ Fully synced`;
  } else {
    statusLine = `🔄 Wallet syncing - ${behind.toLocaleString()} blocks behind`;
  }

  await sendTelegramMessage(botToken, chatId, [
    '🔗 <b>Sync Status</b>',
    '',
    `Wallet height:  <code>${walletH.toLocaleString()}</code>`,
    `Node height:    <code>${nodeHeight.toLocaleString()}</code>`,
    '',
    statusLine,
  ].join('\n'));
}

// ── /address ──────────────────────────────────────────────────────────────────

async function cmdAddress(botToken: string, chatId: string, args: string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== '0') {
    await sendTelegramMessage(botToken, chatId, 'Use /address 0. Telegram can only generate addresses for account 0.');
    return;
  }
  const { address } = await withWalletLifecycle(async () => {
    const walletId = selectedWallet().id;
    const network = walletNetwork();
    const info = await verifySelectedWallet(walletId, walletInfo);
    const context = accountContext(info, network, new URLSearchParams());
    const account = accountTarget(context, { walletId, network, account: args[0] });
    if (account !== 0) throw new Error('Account 0 is not available in this wallet.');
    return newAddress(account);
  });

  // Generate QR code PNG buffer
  let qrBuffer: Buffer | null = null;
  try {
    qrBuffer = await QRCode.toBuffer(address, { type: 'png', width: 300, margin: 2 });
  } catch {
    // Fall back to text-only if QR generation fails
  }

  const caption = `📬 <b>Fresh Receive Address (account 0)</b>\n\n<code>${address}</code>`;
  if (qrBuffer) {
    await sendTelegramPhoto(botToken, chatId, qrBuffer, caption);
  } else {
    await sendTelegramMessage(botToken, chatId, caption);
  }
}

// ── /status ───────────────────────────────────────────────────────────────────

async function cmdStatus(botToken: string, chatId: string): Promise<void> {
  const [info, chainstate, walletBlock, nodeHeight, stakingStatus] = await Promise.all([
    walletInfo(),
    nodeChainstateInfo(),
    walletBestBlock(),
    nodeBestBlockHeight(),
    getStakingStatus(0).catch(() => null as null),
  ]);

  const behind   = nodeHeight - walletBlock.height;
  const ibd      = chainstate.is_initial_block_download;
  const synced   = !ibd && behind <= 2;
  const network  = (process.env.NETWORK ?? 'mainnet').toLowerCase();
  const stakeStr = stakingStatus === 'Staking' ? '⛏ Staking active' : '💤 Not staking';

  await sendTelegramMessage(botToken, chatId, [
    '📊 <b>Node &amp; Wallet Status</b>',
    '',
    `🌐 Network:  <code>${escapeHtml(network)}</code>`,
    `📦 Node:     <code>${nodeHeight.toLocaleString()}</code> blocks${ibd ? ' (syncing)' : ''}`,
    `💼 Wallet:   <code>${walletBlock.height.toLocaleString()}</code> blocks${synced ? ' ✅' : ` (${behind} behind)`}`,
    `🆔 Wallet ID: <code>${info.wallet_id.slice(0, 20)}…</code>`,
    '',
    `Account 0: ${stakeStr}`,
  ].join('\n'));
}

// ── /staking [on|off] ─────────────────────────────────────────────────────────

async function cmdStaking(botToken: string, chatId: string, args: string[], messageId?: number): Promise<void> {
  const subCmd = args[0]?.toLowerCase();

  if (subCmd === 'on' || subCmd === 'off') {
    if (args.length !== 2 || args[1] !== '0') {
      if (messageId) await deleteTelegramMessage(botToken, chatId, messageId);
      await sendTelegramMessage(botToken, chatId, 'Never post an authenticator code in chat. Send /staking on 0 or /staking off 0 without a code.');
      return;
    }
    const queued = await requestStakingChange(botToken, chatId, subCmd === 'on', Number(args[1]));
    await sendTelegramMessage(botToken, chatId, queued
      ? `Request to turn staking ${subCmd} for account 0 expires in five minutes. Approve in Nexus → Management → Settings → Telegram. Never post a code here.`
      : 'No request was queued. Check the open wallet and enable staking requests in Nexus → Settings → Telegram.');
    return;
  }

  // ── Read-only: /staking (no args) - show status ────────────────────────────
  if (!(getPref<boolean>('telegram.staking.status') ?? true)) {
    await sendTelegramMessage(botToken, chatId,
      '🔒 Staking status command is disabled.\n\nEnable it in Management → Settings → Telegram notifications.');
    return;
  }

  if (subCmd && subCmd !== 'status') {
    await sendTelegramMessage(botToken, chatId,
      'Usage: /staking for status; /staking on 0 or /staking off 0 to request a change. Approve in Nexus.');
    return;
  }

  const [status, pools, delegations] = await Promise.all([
    getStakingStatus(0),
    listPools(0).catch(() => [] as Awaited<ReturnType<typeof listPools>>),
    listDelegations(0).catch(() => [] as Awaited<ReturnType<typeof listDelegations>>),
  ]);

  const statusEmoji = status === 'Staking' ? '⛏' : '💤';
  const lines: string[] = [
    `${statusEmoji} <b>Account 0 Staking Status: ${status}</b>`,
    '',
  ];

  if (pools.length > 0) {
    lines.push(`<b>Pools (${pools.length}):</b>`);
    for (const p of pools) {
      lines.push(`• <code>${escapeHtml(p.pool_id.slice(0, 16))}…</code>`);
      lines.push(`  Balance: ${p.balance.decimal} ML`);
      lines.push(`  Staker balance: ${p.pledge.decimal} ML`);
    }
  } else {
    lines.push('No staking pools.');
  }

  if (delegations.length > 0) {
    lines.push('');
    lines.push(`<b>Delegations (${delegations.length}):</b>`);
    let totalDel = 0n;
    for (const d of delegations) {
      totalDel += BigInt(d.balance.atoms);
      lines.push(`• Pool <code>${escapeHtml(d.pool_id.slice(0, 16))}…</code>: ${d.balance.decimal} ML`);
    }
    const totalDecimal = (Number(totalDel) / 1e11).toFixed(4);
    lines.push(`Total delegated: <b>${totalDecimal} ML</b>`);
  }

  lines.push('');
  lines.push('<i>Request a change with /staking on 0 or /staking off 0. Approve only in Nexus.</i>');

  await sendTelegramMessage(botToken, chatId, lines.join('\n'));
}
