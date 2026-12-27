import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStakingStatus, walletLockPrivateKeys, type WalletInfo } from './wallet-rpc';
import { lockIfIdle, readWalletStaking } from './wallet-staking-guard';

vi.mock('./wallet-rpc', () => ({ getStakingStatus: vi.fn(), walletLockPrivateKeys: vi.fn() }));
vi.mock('./wallet-selection', () => ({ walletNetwork: () => 'mainnet' }));

const single = { wallet_id: 'w', account_names: [null] };
const multi = { wallet_id: 'w', account_names: [null, 'Ops', null] };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getStakingStatus).mockResolvedValue('NotStaking');
});

describe('wallet staking guard', () => {
  it('protects a single staking account', async () => {
    vi.mocked(getStakingStatus).mockResolvedValue('Staking');
    expect(await lockIfIdle(single, 'w')).toBe('Staking');
    expect(walletLockPrivateKeys).not.toHaveBeenCalled();
  });

  it('rechecks every account on lock even if the displayed wallet was idle', async () => {
    expect(await readWalletStaking(multi, 'w')).toBe('NotStaking');
    vi.mocked(getStakingStatus).mockImplementation(async index => index === 2 ? 'Staking' : 'NotStaking');
    expect(await lockIfIdle(multi, 'w')).toBe('Staking');
    expect(vi.mocked(getStakingStatus).mock.calls).toEqual([[0], [1], [2], [0], [1], [2]]);
    expect(walletLockPrivateKeys).not.toHaveBeenCalled();
  });

  it.each([single, multi])('locks only after all accounts report idle: $account_names', async info => {
    expect(await lockIfIdle(info, 'w')).toBe('NotStaking');
    expect(vi.mocked(getStakingStatus).mock.calls).toEqual(info.account_names.map((_, index) => [index]));
    expect(walletLockPrivateKeys).toHaveBeenCalledTimes(1);
  });

  it.each([single, multi])('refuses a failed probe: $account_names', async info => {
    vi.mocked(getStakingStatus).mockImplementation(async index => {
      if (index === info.account_names.length - 1) throw new Error('offline');
      return 'NotStaking';
    });
    expect(await lockIfIdle(info, 'w')).toBe('Unknown');
    expect(walletLockPrivateKeys).not.toHaveBeenCalled();
  });

  it('preserves the locked-wallet signal without authorizing a lock', async () => {
    vi.mocked(getStakingStatus).mockRejectedValue(new Error('Wallet is locked'));
    expect(await lockIfIdle(single, 'w')).toBe('Locked');
    expect(walletLockPrivateKeys).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 'unknown', false])('refuses a malformed status: %j', async status => {
    vi.mocked(getStakingStatus).mockResolvedValueOnce('NotStaking').mockResolvedValueOnce(status as never);
    expect(await lockIfIdle(multi, 'w')).toBe('Unknown');
    expect(walletLockPrivateKeys).not.toHaveBeenCalled();
  });

  it.each([null, { wallet_id: 'w' }, { ...single, wallet_id: 'other' },
    { ...single, account_names: [] }, { ...single, account_names: [null, 42] },
    { ...single, account_names: Array(2) }, { ...single, account_names: 'bad' },
  ])('refuses an unverified wallet or invalid directory: %j', async info => {
    expect(await lockIfIdle(info as WalletInfo | null, 'w')).toBe('Unknown');
    expect(getStakingStatus).not.toHaveBeenCalled();
    expect(walletLockPrivateKeys).not.toHaveBeenCalled();
  });
});
