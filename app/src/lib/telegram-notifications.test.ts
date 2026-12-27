import { beforeEach, expect, it, vi } from 'vitest';
import { freshState, pollNotifications } from './telegram-notifications';

const feeds = vi.hoisted(() => ({ id: 'A', staking: true, balance: vi.fn(), blocks: vi.fn(), transactions: vi.fn(), send: vi.fn() }));
vi.mock('./prefs-db', () => ({ getPref: (key: string) => {
  if (key === 'wallet.selection') return { file: 'mintlayer.wallet', id: feeds.id };
  if (key === 'telegram.notify.staking') return feeds.staking;
  return null;
} }));
vi.mock('./telegram', () => ({ sendTelegramMessage: feeds.send }));
vi.mock('./wallet-rpc', () => ({
  walletInfo: async () => ({ wallet_id: feeds.id }),
  getBalance: feeds.balance,
  walletBestBlock: async () => ({ height: 1 }),
  nodeBestBlockHeight: async () => 1,
  listCreatedBlocksPage: feeds.blocks,
  listTransactions: feeds.transactions,
}));

it('reports a balance increase exactly once when block attribution is unavailable', async () => {
  const state = freshState();
  await pollNotifications('test', 'chat', state);
  state.lastBalanceAtoms = 50n;
  feeds.blocks.mockRejectedValueOnce(new Error('offline'));
  await pollNotifications('test', 'chat', state);
  await pollNotifications('test', 'chat', state);
  expect(feeds.send).toHaveBeenCalledTimes(1);
  expect(feeds.send).toHaveBeenCalledWith('test', 'chat', expect.stringContaining('Balance increased'));
});

beforeEach(() => {
  vi.clearAllMocks();
  feeds.id = 'A';
  feeds.staking = true;
  feeds.balance.mockResolvedValue({ coins: { atoms: '100' } });
  feeds.blocks.mockResolvedValue({ blocks: [{ id: 'A', height: 1 }] });
  feeds.transactions.mockResolvedValue([]);
});

it('samples only account 0 and labels its receipt separately from wallet sync', async () => {
  const state = freshState();
  const balances = [100, 200];
  feeds.balance.mockImplementation(async account => ({ coins: { atoms: String(balances[account]) } }));
  const poll = () => pollNotifications('test', 'chat', state);
  await poll();
  balances[1]++;
  await poll();
  expect(feeds.send).not.toHaveBeenCalled();
  balances[0]++;
  feeds.transactions.mockResolvedValue([{ id: 'deposit' }]);
  state.walletWasBehind = true;
  await poll();
  expect(feeds.balance.mock.calls).toEqual(Array(3).fill([0, 'Any']));
  expect(feeds.blocks.mock.calls).toEqual(Array(3).fill([0, 100]));
  expect(feeds.transactions.mock.calls).toEqual(Array(3).fill([0, 20]));
  expect(feeds.send.mock.calls).toEqual([
    ['test', 'chat', expect.stringMatching(/account 0/i)],
    ['test', 'chat', expect.stringContaining('Wallet sync complete')],
  ]);
  expect(feeds.send.mock.calls[1][2]).not.toMatch(/account 0/i);
});

it('notifies once when a full page rolls forward, not on a reorg at the same height', async () => {
  const state = freshState();
  const poll = () => pollNotifications('test', 'chat', state);
  const page = (...ids: string[]) => ({ blocks: ids.map(id => ({ id, height: Number(id[0]) })), next_cursor: {} });
  feeds.blocks.mockResolvedValueOnce(page('3a', '2a')).mockResolvedValueOnce(page('4a', '3a')).mockResolvedValue(page('4b', '3a'));
  await poll(); await poll(); await poll(); await poll();
  expect(feeds.send).toHaveBeenCalledTimes(1);
  expect(feeds.send.mock.calls[0][2]).toContain('1 new block');
  expect(feeds.send.mock.calls[0][2]).not.toContain('Total blocks');
});

it('does not report a wallet switch as an incoming payment or confirmation', async () => {
  const state = freshState();
  await pollNotifications('test', 'chat', state);
  state.lastBalanceAtoms = 1n;
  feeds.id = 'B';
  feeds.transactions.mockResolvedValue([{ id: 'existing' }]);
  await pollNotifications('test', 'chat', state);
  expect(feeds.send).not.toHaveBeenCalled();
  expect(state.lastBalanceAtoms).toBe(100n);
});

it('reports a neutral balance increase when a staking alert would be disabled', async () => {
  const state = freshState();
  await pollNotifications('test', 'chat', state);
  feeds.staking = false;
  state.lastBalanceAtoms = 1n;
  feeds.blocks.mockResolvedValue({ blocks: [{ id: 'B', height: 2 }, { id: 'A', height: 1 }] });
  await pollNotifications('test', 'chat', state);
  expect(feeds.send).toHaveBeenCalledWith('test', 'chat', expect.stringContaining('Balance increased'));
});

it('retains the last good snapshots and reports the first confirmation after an empty history', async () => {
  const state = freshState();
  const poll = () => pollNotifications('test', 'chat', state);
  await poll();
  feeds.blocks.mockRejectedValueOnce(new Error('offline'));
  feeds.transactions.mockRejectedValueOnce(new Error('offline'));
  await poll();
  feeds.transactions.mockResolvedValue([{ id: 'a' }]);
  await poll();
  await poll();
  expect(feeds.send).toHaveBeenCalledTimes(1);
  expect(feeds.send).toHaveBeenCalledWith('test', 'chat', expect.stringContaining('1 transaction confirmed'));
});

it('baselines each feed independently after an unavailable first poll', async () => {
  const state = freshState();
  feeds.blocks.mockRejectedValueOnce(new Error('offline'));
  feeds.transactions.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ id: 'old' }]);
  await pollNotifications('test', 'chat', state);
  await pollNotifications('test', 'chat', state);
  expect(feeds.send).not.toHaveBeenCalled();
  feeds.transactions.mockRejectedValueOnce(new Error('offline'));
  feeds.blocks.mockResolvedValue({ blocks: [{ id: 'B', height: 2 }, { id: 'A', height: 1 }] });
  await pollNotifications('test', 'chat', state);
  await pollNotifications('test', 'chat', state);
  expect(feeds.send).toHaveBeenCalledTimes(1);
  expect(feeds.send).toHaveBeenCalledWith('test', 'chat', expect.stringContaining('1 new block'));
});
