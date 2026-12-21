import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireStepUp } from '@/lib/step-up';
import { deletePref, setPref } from '@/lib/prefs-db';
import { approveStakingChange, pendingStakingChange, requestStakingChange, saveTelegramChannel, setTelegramStakingControls, telegramStakingGrant } from './telegram-controls';

vi.hoisted(() => { process.env.PREFS_DB_PATH = ':memory:'; });
vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));

vi.mock('./wallet-rpc', () => ({ walletInfo: async () => ({ wallet_id: 'A' }) }));
afterEach(() => vi.unstubAllEnvs());
const request = new Request('https://localhost/management/settings', { method: 'POST' });

beforeEach(() => {
  vi.resetAllMocks();
  for (const key of ['staking.grant', 'staking.request', 'staking.controls', 'bot_token', 'chat_id']) deletePref(`telegram.${key}`);
  vi.stubEnv('NETWORK', 'mainnet');
  setPref('wallet.selection', { file: 'mintlayer.wallet', id: 'A' });
  saveTelegramChannel('fixture-bot', '42');
});

describe('Telegram staking controls', () => {
  it.each(['wallet', 'network'])('invalidates an outstanding request on a %s switch before step-up', async change => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    expect(await requestStakingChange('fixture-bot', '42', true)).toBe(true);
    const previous = pendingStakingChange()!;
    if (change === 'wallet') setPref('wallet.selection', { file: 'mintlayer.wallet', id: 'B' });
    else vi.stubEnv('NETWORK', 'testnet');
    vi.mocked(requireStepUp).mockClear();
    expect(pendingStakingChange()).toBeNull();
    expect(approveStakingChange(previous.id, '123456', request).ok).toBe(false);
    expect(requireStepUp).not.toHaveBeenCalled();
  });

  it('requires local approval for the exact pending request and consumes it once', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    expect(await requestStakingChange('fixture-bot', '42', true)).toBe(true);
    const first = pendingStakingChange()!;
    await requestStakingChange('fixture-bot', '42', false);
    const second = pendingStakingChange()!;
    expect(approveStakingChange(first.id, '123456', request).ok).toBe(false);
    vi.mocked(requireStepUp).mockReturnValueOnce({ ok: false, status: 401, error: 'Invalid code' });
    expect(approveStakingChange(second.id, '', request).ok).toBe(false);
    expect(approveStakingChange(second.id, '123456', request)).toEqual({ ok: true, enabled: false });
    expect(approveStakingChange(second.id, '123456', request).ok).toBe(false);
  });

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
