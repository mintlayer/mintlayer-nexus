import { createHash, randomUUID } from 'node:crypto';
import { selectedWallet, verifySelectedWallet, walletNetwork, withWalletLifecycle } from './wallet-selection';
import { walletInfo } from './wallet-rpc';
import { accountContext, accountTarget } from './accounts';
import { deletePref, getPref, getStringPref, setPref, withPrefsTransaction } from '@/lib/prefs-db';
import { requireStepUp, type StepUpResult } from '@/lib/step-up';

const GRANT_KEY = 'telegram.staking.grant';
const REQUEST_KEY = 'telegram.staking.request';
type StakingRequest = { id: string; grant: string; enabled: boolean; expires: number; walletId: string; network: string; account: 0 };

async function liveTarget(walletId: string, network: string, account: number, query = new URLSearchParams()) {
  try {
    const info = await verifySelectedWallet(walletId, walletInfo);
    const context = accountContext(info, walletNetwork(), query);
    return accountTarget(context, { walletId, network, account: String(account) }) === 0;
  } catch { return false; }
}

export async function requestStakingChange(botToken: string, chatId: string, enabled: boolean, account: number): Promise<boolean> {
  if (account !== 0) return false;
  const grant = telegramStakingGrant(botToken, chatId);
  if (!grant) return false;
  return withWalletLifecycle(async () => {
    const walletId = selectedWallet().id;
    const network = walletNetwork();
    if (!walletId || !await liveTarget(walletId, network, account)) return false;
    setPref<StakingRequest>(REQUEST_KEY, { id: randomUUID(), grant, enabled, walletId, account, network, expires: Date.now() + 300_000 });
    return true;
  });
}

export function pendingStakingChange(): StakingRequest | null {
  const item = getPref<StakingRequest>(REQUEST_KEY);
  if (!item || !Number.isFinite(item.expires) || item.expires <= Date.now() || !item.walletId || item.network !== walletNetwork()) return null;
  // Old accountless requests must be reissued, not silently rebound.
  if (item.account !== 0 || typeof item.enabled !== 'boolean' || !item.id) return null;
  try { if (selectedWallet().id !== item.walletId) return null; } catch { return null; }
  const grant = telegramStakingGrant(getStringPref('telegram.bot_token'), getStringPref('telegram.chat_id'));
  return grant && item.grant === grant ? item : null;
}

// The settings POST holds the exclusive wallet lease through dispatch. Do not
// keep a SQLite transaction open across the live account-directory check.
export async function approveStakingChange(id: string, code: unknown, request: Request, target: number | undefined, clientAddress?: string) {
  const reviewed = pendingStakingChange();
  if (!reviewed || reviewed.id !== id || reviewed.account !== target ||
      !await liveTarget(reviewed.walletId, reviewed.network, reviewed.account, new URL(request.url).searchParams)) {
    return { ok: false as const, error: 'Verify account 0 and request the staking change again.' };
  }
  return withPrefsTransaction(() => {
    const item = pendingStakingChange();
    if (!item || item.id !== id || item.account !== target || item.walletId !== reviewed.walletId || item.network !== reviewed.network ||
        item.grant !== reviewed.grant || item.enabled !== reviewed.enabled) return { ok: false as const, error: 'Request expired or replaced. Reload to review the current request.' };
    const check = requireStepUp(code, request, clientAddress);
    if (!check.ok) return check;
    deletePref(REQUEST_KEY);
    return { ok: true as const, enabled: item.enabled, account: item.account };
  });
}

interface StakingGrant {
  id: string;
  identity: string;
}

function identity(botToken: string, chatId: string): string {
  return createHash('sha256').update(JSON.stringify([botToken, chatId])).digest('hex');
}

export function telegramStakingGrant(botToken: string, chatId: string): string | null {
  if (!botToken || !chatId) return null;
  const grant = getPref<StakingGrant>(GRANT_KEY);
  return grant?.identity === identity(botToken, chatId) ? grant.id : null;
}

export function setTelegramStakingControls(enable: boolean, code: unknown, request: Request, clientAddress?: string): StepUpResult {
  if (!enable) {
    deletePref(GRANT_KEY);
    return { ok: true };
  }
  const step = requireStepUp(code, request, clientAddress);
  if (!step.ok) return step;
  return withPrefsTransaction(() => {
    const botToken = getStringPref('telegram.bot_token');
    const chatId = getStringPref('telegram.chat_id');
    if (!botToken || !chatId) return { ok: false, status: 409, error: 'Configure a bot and private chat first.' };
    setPref(GRANT_KEY, { id: randomUUID(), identity: identity(botToken, chatId) });
    return { ok: true };
  });
}

export function saveTelegramChannel(botToken: string, chatId: string): void {
  withPrefsTransaction(() => {
    if (botToken !== getStringPref('telegram.bot_token') || chatId !== getStringPref('telegram.chat_id')) {
      deletePref(GRANT_KEY);
    }
    setPref('telegram.bot_token', botToken);
    setPref('telegram.chat_id', chatId);
  });
}
