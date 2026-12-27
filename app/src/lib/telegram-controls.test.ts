import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireStepUp } from '@/lib/step-up';
import { deletePref, getPref, setPref } from '@/lib/prefs-db';
import { approveStakingChange, pendingStakingChange, requestStakingChange, saveTelegramChannel, setTelegramStakingControls, telegramStakingGrant } from './telegram-controls';

vi.hoisted(() => { process.env.PREFS_DB_PATH = ':memory:'; });
vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));

const current = vi.hoisted(() => vi.fn());
vi.mock('./wallet-rpc', () => ({ walletInfo: current }));
afterEach(() => vi.unstubAllEnvs());
const request = new Request('https://localhost/management/settings', { method: 'POST' });

beforeEach(() => {
  vi.resetAllMocks();
  current.mockResolvedValue({ wallet_id: 'A', account_names: [null, 'Ops'] });
  for (const key of ['staking.grant', 'staking.request', 'staking.controls', 'bot_token', 'chat_id']) deletePref(`telegram.${key}`);
  vi.stubEnv('NETWORK', 'mainnet');
  setPref('wallet.selection', { file: 'mintlayer.wallet', id: 'A' });
  saveTelegramChannel('fixture-bot', '42');
});

describe('Telegram staking controls', () => {
  it.each(['wallet', 'network'])('invalidates an outstanding request on a %s switch before step-up', async change => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    expect(await requestStakingChange('fixture-bot', '42', true, 0)).toBe(true);
    const previous = pendingStakingChange()!;
    if (change === 'wallet') setPref('wallet.selection', { file: 'mintlayer.wallet', id: 'B' });
    else vi.stubEnv('NETWORK', 'testnet');
    vi.mocked(requireStepUp).mockClear();
    expect(pendingStakingChange()).toBeNull();
    expect((await approveStakingChange(previous.id, '123456', request, 0)).ok).toBe(false);
    expect(requireStepUp).not.toHaveBeenCalled();
  });

  it('requires local approval for the exact pending request and consumes it once', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    expect(await requestStakingChange('fixture-bot', '42', true, 0)).toBe(true);
    const first = pendingStakingChange()!;
    await requestStakingChange('fixture-bot', '42', false, 0);
    const second = pendingStakingChange()!;
    expect((await approveStakingChange(first.id, '123456', request, 0)).ok).toBe(false);
    vi.mocked(requireStepUp).mockReturnValueOnce({ ok: false, status: 401, error: 'Invalid code' });
    expect((await approveStakingChange(second.id, '', request, 0)).ok).toBe(false);
    expect(await approveStakingChange(second.id, '123456', request, 0)).toEqual({ ok: true, enabled: false, account: 0 });
    expect((await approveStakingChange(second.id, '123456', request, 0)).ok).toBe(false);
  });

  it('requires a fresh request rather than assuming zero for a legacy accountless request', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    await requestStakingChange('fixture-bot', '42', true, 0);
    const { account, ...legacy } = getPref<Record<string, unknown>>('telegram.staking.request')!;
    expect(account).toBe(0);
    setPref('telegram.staking.request', legacy);
    vi.mocked(requireStepUp).mockClear();
    expect(pendingStakingChange()).toBeNull();
    expect((await approveStakingChange(String(legacy.id), '123456', request, 0)).ok).toBe(false);
    expect(requireStepUp).not.toHaveBeenCalled();
  });

  it.each([{ wallet_id: 'A', account_names: [] }, { wallet_id: 'B', account_names: [null] }, { wallet_id: 'A' }])('refuses a changed live directory before approval: %j', async directory => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    await requestStakingChange('fixture-bot', '42', true, 0);
    const queued = pendingStakingChange()!;
    vi.mocked(requireStepUp).mockClear();
    current.mockResolvedValue(directory);
    expect((await approveStakingChange(queued.id, '123456', request, 0)).ok).toBe(false);
    expect(requireStepUp).not.toHaveBeenCalled();
  });

  it('never approves a different or absent account from another tab', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    expect(await requestStakingChange('fixture-bot', '42', true, 1)).toBe(false);
    await requestStakingChange('fixture-bot', '42', true, 0);
    const queued = pendingStakingChange()!;
    vi.mocked(requireStepUp).mockClear();
    for (const target of [1, undefined]) expect((await approveStakingChange(queued.id, '123456', request, target)).ok).toBe(false);
    expect(requireStepUp).not.toHaveBeenCalled();
  });

  it.each([1, '0', 'all', null])('rejects a stored account of %j before step-up', async account => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    setTelegramStakingControls(true, '123456', request);
    await requestStakingChange('fixture-bot', '42', true, 0);
    const queued = pendingStakingChange()!;
    setPref('telegram.staking.request', { ...queued, account });
    vi.mocked(requireStepUp).mockClear();
    expect(pendingStakingChange()).toBeNull();
    expect((await approveStakingChange(queued.id, '123456', request, 0)).ok).toBe(false);
    expect(requireStepUp).not.toHaveBeenCalled();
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
