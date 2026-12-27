import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountContext } from './accounts';
import { transactionHistory } from './transaction-accounts';
import { getTransactionSignedRaw, listPendingTransactions, listTransactions } from './wallet-rpc';

vi.mock('./wallet-rpc', () => ({
  listTransactions: vi.fn(), listPendingTransactions: vi.fn(), getTransactionSignedRaw: vi.fn(),
}));

const context = accountContext({ wallet_id: 'wallet', account_names: ['Ops', null, 'Ops'] }, 'regtest', new URLSearchParams());
const tx = (id: string, height: number) => ({ id, height, timestamp: { timestamp: height } });

describe('transactionHistory', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(listTransactions).mockResolvedValue([]);
    vi.mocked(listPendingTransactions).mockResolvedValue([]);
    vi.mocked(getTransactionSignedRaw).mockResolvedValue(null);
  });

  it('uses only the selected nonzero account for both lists and raw data', async () => {
    vi.mocked(listTransactions).mockResolvedValue([tx('confirmed', 1)]);
    vi.mocked(listPendingTransactions).mockResolvedValue(['pending']);
    const history = await transactionHistory({ ...context, scope: 1 });
    expect(listTransactions).toHaveBeenCalledExactlyOnceWith(1, 50);
    expect(listPendingTransactions).toHaveBeenCalledExactlyOnceWith(1);
    expect(getTransactionSignedRaw).toHaveBeenCalledExactlyOnceWith('confirmed', 1);
    expect(history?.pending).toEqual([{ id: 'pending', accounts: [context.accounts[1]] }]);
  });

  it('merges in chain order, retaining every distinct account per ID and reading details only once', async () => {
    vi.mocked(listTransactions).mockImplementation(async index => [
      [tx('shared', 3), tx('old', 1)], [tx('new', 4)], [tx('shared', 3), tx('middle', 2)],
    ][index!]);
    vi.mocked(listPendingTransactions).mockImplementation(async index => index === 1 ? ['single'] : ['both', 'both']);
    const history = await transactionHistory(context);
    expect(history?.transactions.map(row => row.id)).toEqual(['new', 'shared', 'middle', 'old']);
    const shared = [context.accounts[0], context.accounts[2]];
    expect(history?.transactions[1].accounts).toEqual(shared);
    expect(history?.pending).toEqual([{ id: 'both', accounts: shared }, { id: 'single', accounts: [context.accounts[1]] }]);
    expect(getTransactionSignedRaw).toHaveBeenCalledTimes(4);
    expect(getTransactionSignedRaw).toHaveBeenCalledWith('new', 1);
    expect(getTransactionSignedRaw).toHaveBeenCalledWith('middle', 2);
    expect(getTransactionSignedRaw).toHaveBeenCalledWith('shared', 0);
  });

  it('limits the combined view before raw lookups and keeps unavailable details explicit', async () => {
    vi.mocked(listTransactions).mockImplementation(async index => Array.from({ length: 50 }, (_, i) => tx(`${index}:${i}`, index! * 50 + i)));
    vi.mocked(getTransactionSignedRaw).mockRejectedValue(new Error('unavailable'));
    const history = await transactionHistory(context);
    expect(history?.transactions).toHaveLength(50);
    expect(history?.transactions[0]).toMatchObject({ id: '2:49', detail: null });
    expect(getTransactionSignedRaw).toHaveBeenCalledTimes(50);
  });

  it.each(['confirmed', 'pending', 'missing list', 'conflicting height', 'conflicting status'])('withholds history and actions on incomplete reads: %s', async failure => {
    vi.mocked(listTransactions).mockResolvedValue([tx('confirmed', 1)]);
    vi.mocked(listPendingTransactions).mockResolvedValue(['pending']);
    if (failure === 'confirmed') vi.mocked(listTransactions).mockRejectedValueOnce(new Error('offline'));
    if (failure === 'pending') vi.mocked(listPendingTransactions).mockRejectedValueOnce(new Error('offline'));
    if (failure === 'missing list') vi.mocked(listPendingTransactions).mockResolvedValueOnce(null as unknown as string[]);
    if (failure === 'conflicting height') vi.mocked(listTransactions).mockResolvedValueOnce([tx('confirmed', 2)]);
    if (failure === 'conflicting status') vi.mocked(listPendingTransactions).mockResolvedValueOnce(['confirmed']);
    expect(await transactionHistory(context)).toBeNull();
    expect(getTransactionSignedRaw).not.toHaveBeenCalled();
  });
});
