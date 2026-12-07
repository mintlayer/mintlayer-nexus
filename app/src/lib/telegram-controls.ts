import { createHash, randomUUID } from 'node:crypto';
import { deletePref, getPref, getStringPref, setPref, withPrefsTransaction } from '@/lib/prefs-db';
import { requireStepUp, type StepUpResult } from '@/lib/step-up';

const GRANT_KEY = 'telegram.staking.grant';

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
