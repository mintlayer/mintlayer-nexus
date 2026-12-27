import { createHash, randomUUID } from 'node:crypto';
import { selectedWallet, verifySelectedWallet, walletNetwork, withWalletLifecycle } from './wallet-selection';
import { walletInfo } from './wallet-rpc';
import { deletePref, getPref, getStringPref, setPref, withPrefsTransaction } from '@/lib/prefs-db';
import { requireStepUp, type StepUpResult } from '@/lib/step-up';

const GRANT_KEY = 'telegram.staking.grant';
const REQUEST_KEY = 'telegram.staking.request';
type StakingRequest = { id: string; grant: string; enabled: boolean; expires: number; walletId: string; network: string; account: 0 };

export async function requestStakingChange(botToken: string, chatId: string, enabled: boolean): Promise<boolean> {
  const grant = telegramStakingGrant(botToken, chatId);
  if (!grant) return false;
  return withWalletLifecycle(async () => {
    const walletId = selectedWallet().id;
    if (!walletId) return false;
    await verifySelectedWallet(walletId, walletInfo);
    setPref<StakingRequest>(REQUEST_KEY, { id: randomUUID(), grant, enabled, walletId, account: 0, network: walletNetwork(), expires: Date.now() + 300_000 });
    return true;
  });
}

export function pendingStakingChange(): StakingRequest | null {
  const item = getPref<Omit<StakingRequest, 'account'> & { account?: unknown }>(REQUEST_KEY);
  if (!item || item.expires <= Date.now() || !item.walletId || item.network !== walletNetwork()) return null;
  // Legacy requests omitted the account and always meant 0, never the approving tab's scope.
  if (item.account !== undefined && item.account !== 0) return null;
  try { if (selectedWallet().id !== item.walletId) return null; } catch { return null; }
  const grant = telegramStakingGrant(getStringPref('telegram.bot_token'), getStringPref('telegram.chat_id'));
  return grant && item.grant === grant ? { ...item, account: 0 } : null;
}

export function approveStakingChange(id: string, code: unknown, request: Request, clientAddress?: string) {
  return withPrefsTransaction(() => {
    const item = pendingStakingChange();
    if (!item || item.id !== id) return { ok: false as const, error: 'Request expired or replaced. Reload to review the current request.' };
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
