import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requireStepUp } from '@/lib/step-up';
import { deletePref, setPref } from '@/lib/prefs-db';
import { saveTelegramChannel, setTelegramStakingControls, telegramStakingGrant } from './telegram-controls';

vi.hoisted(() => { process.env.PREFS_DB_PATH = ':memory:'; });
vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));

const request = new Request('https://localhost/management/settings', { method: 'POST' });

beforeEach(() => {
  vi.resetAllMocks();
  for (const key of ['staking.grant', 'staking.controls', 'bot_token', 'chat_id']) deletePref(`telegram.${key}`);
  saveTelegramChannel('fixture-bot', '42');
});

describe('Telegram staking controls', () => {
  it('requires an explicit grant with a fresh code', () => {
    setPref('telegram.staking.controls', true);
    vi.mocked(requireStepUp).mockReturnValue({ ok: false, status: 401, error: 'Invalid code' });
    expect(setTelegramStakingControls(true, '', request).ok).toBe(false);
    expect(telegramStakingGrant('fixture-bot', '42')).toBeNull();
  });

  it('binds the grant to one channel and revokes it on rotation or disable', () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    expect(setTelegramStakingControls(true, '123456', request).ok).toBe(true);
    const id = telegramStakingGrant('fixture-bot', '42');
    expect(id).toBeTruthy();
    expect(telegramStakingGrant('fixture-bot', '43')).toBeNull();
    saveTelegramChannel('fixture-bot', '42');
    expect(telegramStakingGrant('fixture-bot', '42')).toBe(id);
    saveTelegramChannel('different-bot', '42');
    expect(telegramStakingGrant('fixture-bot', '42')).toBeNull();
    expect(telegramStakingGrant('different-bot', '42')).toBeNull();
    expect(setTelegramStakingControls(true, '654321', request).ok).toBe(true);
    expect(telegramStakingGrant('different-bot', '42')).toBeTruthy();
    expect(setTelegramStakingControls(false, '', request).ok).toBe(true);
    expect(telegramStakingGrant('different-bot', '42')).toBeNull();
    expect(requireStepUp).toHaveBeenCalledTimes(2);
  });
});
