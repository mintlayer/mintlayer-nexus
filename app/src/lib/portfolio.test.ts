import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountContext } from './accounts';
import { readBalances, readActivity, sumBalances, tokenMetadata } from './portfolio';
import { invalidateWalletSnapshots, withWalletLifecycle } from './wallet-selection';
import { getBalance, getStakingStatus, listCreatedBlocksPage, listPendingTransactions } from './wallet-rpc';

vi.mock('./prefs-db', () => ({}));
vi.mock('./wallet-rpc', () => ({ getBalance: vi.fn(), getStakingStatus: vi.fn(), listCreatedBlocksPage: vi.fn(), listPendingTransactions: vi.fn() }));
const ctx = accountContext({ wallet_id: 'a', account_names: [null,'Ops',null] }, 'mainnet', new URLSearchParams());
const balance = (atoms: string, decimal: string) => ({ coins: { atoms, decimal }, tokens: {} });

beforeEach(async () => {
  vi.resetAllMocks();
  await withWalletLifecycle(async () => {});
  vi.mocked(getBalance).mockResolvedValue(balance('1', '0.00000000001'));
});

describe('verified account portfolio', () => {
  it('aggregates exact fractional ML and tokens by ID, not symbol', () => {
    const raw: Parameters<typeof sumBalances>[0] = [
      { ...balance('12345678901234567891', '123456789.01234567891'), tokens: { a: { atoms: '10', decimal: '1' } } },
      { ...balance('9', '0.00000000009'), tokens: { a: { atoms: '5', decimal: '0.5' }, b: { atoms: '1', decimal: '1' } } },
    ];
    expect(sumBalances(raw)).toEqual({ coins: { atoms: '12345678901234567900', decimal: '123456789.012345679' }, tokens: {
      a: { atoms: '15', decimal: '1.5' }, b: { atoms: '1', decimal: '1' },
    } });
    expect(raw[0].tokens.a.decimal).toBe('1');
  });

  it('shares reads across tabs without mixing locked/available and invalidates on wallet operations', async () => {
    const single = { ...ctx, scope: 1 };
    const [all, one] = await Promise.all([readBalances(ctx, 'Unlocked'), readBalances(single, 'Unlocked')]);
    expect(all.total?.coins.atoms).toBe('3');
    expect(one.total?.coins.atoms).toBe('1');
    expect(getBalance).toHaveBeenCalledTimes(3);
    await readBalances(single, 'Locked');
    await readBalances(single, 'Unlocked');
    expect(getBalance).toHaveBeenCalledTimes(4);
    await withWalletLifecycle(async () => {});
    await readBalances(single, 'Unlocked');
    expect(getBalance).toHaveBeenCalledTimes(5);
  });

  it('withholds a total if a wallet event interrupts aggregation', async () => {
    vi.mocked(getBalance).mockImplementationOnce(async () => {
      invalidateWalletSnapshots();
      return balance('3', '0.00000000003');
    });
    const result = await readBalances(ctx, 'Unlocked');
    expect(result.total).toBeNull();
    expect(result.rows).toHaveLength(0);
  });

  it('uses token identity and drops duplicates instead of trusting response order', () => {
    const token = (token_id: string) => ({ type: 'FungibleToken', content: { token_id } } as import('./wallet-rpc').TokenInfo);
    const b = token('b');
    const results = tokenMetadata(['a','b','c'], [b, token('a'), token('unexpected'), token('a'), null]);
    expect([...results]).toEqual([['b', b]]);
  });

  it('does not invent blocks for missing IDs', async () => {
    vi.mocked(getStakingStatus).mockResolvedValue('NotStaking');
    vi.mocked(listPendingTransactions).mockResolvedValue([]);
    vi.mocked(listCreatedBlocksPage).mockResolvedValue({ blocks: [{ id: '', height: 1, pool_id: 'p' }] });
    expect((await readActivity(ctx)).blocks).toBeNull();
  });

  it('withholds partial totals and retries failed accounts', async () => {
    vi.mocked(getBalance).mockRejectedValueOnce(new Error('private'));
    const snapshot = await readBalances(ctx, 'Unlocked');
    expect(snapshot.total).toBeNull();
    expect(snapshot.rows).toHaveLength(2);
    expect(JSON.stringify(snapshot)).not.toContain('private');
    expect((await readBalances(ctx, 'Unlocked')).total?.coins.atoms).toBe('3');
    expect(getBalance).toHaveBeenCalledTimes(4);
  });

  it('deduplicates cross-account transactions and block IDs, retaining truncation and missing status', async () => {
    vi.mocked(getStakingStatus).mockResolvedValue('Staking').mockRejectedValueOnce(new Error('unknown'));
    vi.mocked(listPendingTransactions).mockResolvedValue(['same']);
    vi.mocked(listCreatedBlocksPage).mockResolvedValue({ blocks: [{ id: 'a', height: 1, pool_id: 'p' }], next_cursor: { id: 'a', height: 1 } });
    const activity = await readActivity(ctx);
    expect(activity).toMatchObject({ staking: null, pending: 1, blocks: '1+' });
    expect(activity.statuses).toEqual([null, 'Staking', 'Staking']);
  });
});
