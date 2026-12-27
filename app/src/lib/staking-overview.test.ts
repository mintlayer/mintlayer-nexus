import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountContext } from './accounts';
import { readStaking, saturation, formatML } from './staking-overview';
import { listPools, listDecommissionablePools, listDelegations, type PoolInfo, getStakingStatus } from './wallet-rpc';
import { invalidateWalletSnapshots } from './wallet-selection';
vi.mock('./wallet-rpc', () => ({ listPools: vi.fn(), listDecommissionablePools: vi.fn(), listDelegations: vi.fn(), getStakingStatus: vi.fn() }));
vi.mock('./prefs-db', () => ({}));
const ctx = accountContext({ wallet_id: 'a', account_names: [null, 'Ops', 'Cold'] }, 'mainnet', new URLSearchParams());
const ml = (atoms: string) => ({ atoms, decimal: '0' });
const pool = { pool_id: 'p', balance: ml('1000'), pledge: ml('300') } as PoolInfo;
beforeEach(() => {
  vi.resetAllMocks();
  invalidateWalletSnapshots();
  vi.mocked(listPools).mockImplementation(async i => i === 1 ? [pool] : []);
  vi.mocked(listDecommissionablePools).mockImplementation(async i => i === 2 ? [pool] : []);
  vi.mocked(getStakingStatus).mockImplementation(async i => i === 1 ? 'Staking' : 'NotStaking');
  vi.mocked(listDelegations).mockImplementation(async i => i === 0 ? [
    { pool_id: 'p', delegation_id: 'mine', balance: ml('200') },
    { pool_id: 'external', delegation_id: 'elsewhere', balance: ml('400') },
  ] : []);
});

describe('staking overviews', () => {
  it('separates operators from decommission authority, retaining external delegations', async () => {
    const summary = await readStaking(ctx);
    expect(summary.pools).toHaveLength(1);
    expect(summary.pools[0]).toMatchObject({ operator: { index: 1 }, owner: { index: 2 } });
    expect(summary.delegations.map(d => d.account.index)).toEqual([0, 0]);
    expect(summary.managed).toBe('1000');
    expect(summary.delegated).toBe('600');
    expect(summary.staker).toBe('300');
    expect(summary.rows.map(r => r.status)).toEqual(['NotStaking', 'Staking', 'NotStaking']);
  });
  it('does not assign a different account’s decommission key to the staker', async () => {
    const staker = await readStaking({ ...ctx, scope: 1 });
    expect(staker.pools[0].owner).toBeNull();
    const owner = await readStaking({ ...ctx, scope: 2 });
    expect(owner.pools[0].operator).toBeNull();
    expect(owner.managed).toBe('0');
  });
  it('prevents misleading totals on incomplete responses and refreshes status independently', async () => {
    vi.mocked(listPools).mockRejectedValueOnce(new Error('offline'));
    const result = await readStaking(ctx);
    expect(result.managed).toBeNull();
    expect(result.rows[0].eligible).toBeNull();
    expect(result.delegated).toBe('600');
    await readStaking(ctx);
    expect(listPools).toHaveBeenCalledTimes(4);
    expect(getStakingStatus).toHaveBeenCalledTimes(6);
  });
  it('can defer status without inferring disabled or putting extra RPCs on a warm page', async () => {
    const result = await readStaking(ctx, { deferStatus: true });
    expect(result.rows.every(row => row.status === null)).toBe(true);
    expect(getStakingStatus).not.toHaveBeenCalled();
    vi.clearAllMocks();
    await readStaking(ctx, { deferStatus: true });
    for (const read of [listPools, listDelegations, listDecommissionablePools, getStakingStatus]) expect(read).not.toHaveBeenCalled();
  });
  it('uses the mainnet threshold exactly, distinguishes excess from capacity, and omits unsupported networks', () => {
    expect(saturation('59999080000000000', 'mainnet')).toMatchObject({ percent: '100', excess: false, difference: '0' });
    expect(saturation('59999080000000001', 'mainnet')).toMatchObject({ excess: true, difference: '1' });
    expect(saturation('29999540000000000', 'mainnet')?.percent).toBe('50');
    expect(saturation('100', 'regtest')).toBeNull();
    expect(formatML('12345678901234567891')).toBe('123,456,789.01234567891');
  });
});
