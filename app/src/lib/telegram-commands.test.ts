import { beforeEach, expect, it, vi } from 'vitest';
import { handleUpdate } from './telegram-commands';
import { sendTelegramMessage, sendTelegramPhoto } from './telegram';
import { requestStakingChange } from './telegram-controls';
import { getBalance, getStakingStatus, listDelegations, listPools, newAddress } from './wallet-rpc';

vi.mock('./prefs-db', () => ({
  getPref: (key: string) => key === 'wallet.selection' ? { file: 'mintlayer.wallet', id: 'A' } : null,
}));
vi.mock('./telegram', () => ({ sendTelegramMessage: vi.fn(), sendTelegramPhoto: vi.fn(), deleteTelegramMessage: vi.fn() }));
vi.mock('./telegram-controls', () => ({ requestStakingChange: vi.fn(async () => true) }));
vi.mock('qrcode', () => ({ default: { toBuffer: vi.fn().mockRejectedValue(new Error('QR unavailable')) } }));
vi.mock('./wallet-rpc', () => ({
  walletInfo: async () => ({ wallet_id: 'A', account_names: [null, null] }),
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
  for (const text of ['/balance', '/status', '/staking', '/address']) await command(text);
  expect(vi.mocked(getBalance).mock.calls).toEqual([[0, 'Any']]);
  expect(vi.mocked(getStakingStatus).mock.calls).toEqual([[0], [0]]);
  expect(vi.mocked(listPools).mock.calls).toEqual([[0]]);
  expect(vi.mocked(listDelegations).mock.calls).toEqual([[0]]);
  expect(vi.mocked(newAddress).mock.calls).toEqual([[0]]);
  expect(sendTelegramPhoto).not.toHaveBeenCalled();
  expect(vi.mocked(sendTelegramMessage).mock.calls).toEqual(Array(4).fill(['bot', '42', expect.stringMatching(/account 0/i)]));
  expect(sendTelegramMessage).toHaveBeenLastCalledWith('bot', '42', expect.stringContaining('receive-zero'));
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
