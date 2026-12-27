import { beforeEach, expect, it, vi } from 'vitest';
import { handleUpdate } from './telegram-commands';
import { sendTelegramMessage, sendTelegramPhoto } from './telegram';
import { requestStakingChange } from './telegram-controls';
import { getBalance, getStakingStatus, listDelegations, listPools, newAddress, walletInfo } from './wallet-rpc';
import { withWalletRead } from './wallet-selection';

vi.mock('./prefs-db', () => ({
  getPref: (key: string) => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'A' } : null,
}));
vi.mock('./telegram', () => ({ sendTelegramMessage: vi.fn(async () => {}), sendTelegramPhoto: vi.fn(), deleteTelegramMessage: vi.fn() }));
vi.mock('./telegram-controls', () => ({ requestStakingChange: vi.fn(async () => true) }));
vi.mock('qrcode', () => ({ default: { toBuffer: vi.fn().mockRejectedValue(new Error('QR unavailable')) } }));
vi.mock('./wallet-rpc', () => ({
  WalletRpcError: class WalletRpcError extends Error {},
  walletInfo: vi.fn(async () => ({ wallet_id: 'A', account_names: [null, null] })),
  walletBestBlock: async () => ({ height: 2 }),
  nodeBestBlockHeight: async () => 2,
  nodeChainstateInfo: async () => ({ is_initial_block_download: false }),
  getBalance: vi.fn(async () => ({ coins: { decimal: '5' }, tokens: {} })),
  getStakingStatus: vi.fn(async () => 'Staking'),
  listPools: vi.fn(async () => []),
  listDelegations: vi.fn(async () => []),
  newAddress: vi.fn(async () => ({ address: 'receive-zero' })),
}));

function command(text: string, id = 42) {
  return handleUpdate({ update_id: 1, message: { text, message_id: 2, date: 0, chat: { id, type: 'private' } } }, 'bot', '42');
}

beforeEach(() => vi.clearAllMocks());

it('reports and allocates on account 0 only, including the text-only address fallback', async () => {
  for (const text of ['/balance', '/status', '/staking', '/address 0']) await command(text);
  expect(vi.mocked(getBalance).mock.calls).toEqual([[0, 'Any']]);
  expect(vi.mocked(getStakingStatus).mock.calls).toEqual([[0], [0]]);
  expect(vi.mocked(listPools).mock.calls).toEqual([[0]]);
  expect(vi.mocked(listDelegations).mock.calls).toEqual([[0]]);
  expect(vi.mocked(newAddress).mock.calls).toEqual([[0]]);
  expect(sendTelegramPhoto).not.toHaveBeenCalled();
  expect(vi.mocked(sendTelegramMessage).mock.calls).toEqual(Array(4).fill(['bot', '42', expect.stringMatching(/account 0/i)]));
  expect(sendTelegramMessage).toHaveBeenLastCalledWith('bot', '42', expect.stringContaining('receive-zero'));
});

it.each(['/address', '/address 1', '/address all', '/address 00', '/address -0', '/address 0.0', '/address 0 extra', '/address@bot 1'])('rejects %s without probing or allocating', async text => {
  await command(text);
  expect(newAddress).not.toHaveBeenCalled();
  expect(walletInfo).not.toHaveBeenCalled();
  expect(sendTelegramMessage).toHaveBeenCalledWith('bot', '42', expect.stringContaining('/address 0'));
});

it.each([{ wallet_id: 'B', account_names: [null] }, { wallet_id: 'A', account_names: [] }, { wallet_id: 'A' }])('rejects an unavailable live address target %j', async info => {
  vi.mocked(walletInfo).mockResolvedValueOnce(info as Awaited<ReturnType<typeof walletInfo>>);
  await command('/address 0');
  expect(newAddress).not.toHaveBeenCalled();
  expect(sendTelegramPhoto).not.toHaveBeenCalled();
});

it('checks the account and allocates under the same wallet lease', async () => {
  await command('/address 0', 43);
  expect(walletInfo).not.toHaveBeenCalled();
  const blocked: string[] = [];
  async function checkLease(point: string) {
    try { await withWalletRead(async () => {}); } catch { blocked.push(point); }
  }
  vi.mocked(walletInfo).mockImplementationOnce(async () => {
    await checkLease('directory');
    return { wallet_id: 'A', account_names: [null, 'Ops'] };
  });
  vi.mocked(newAddress).mockImplementationOnce(async () => {
    await checkLease('allocation');
    return { address: 'receive-zero', index: '1' };
  });
  await command('/address@bot 0');
  expect(blocked).toEqual(['directory', 'allocation']);
  expect(newAddress).toHaveBeenCalledExactlyOnceWith(0);
});

it('queues only an explicit account 0 staking request from the configured chat', async () => {
  await command('/staking on', 43);
  expect(sendTelegramMessage).not.toHaveBeenCalled();
  await command('/staking on 1');
  await command('/staking on');
  expect(requestStakingChange).not.toHaveBeenCalled();
  await command('/staking on 0');
  expect(vi.mocked(requestStakingChange).mock.calls).toEqual([['bot', '42', true, 0]]);
  expect(sendTelegramMessage).toHaveBeenLastCalledWith('bot', '42', expect.stringMatching(/account 0/i));
});
