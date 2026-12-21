import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { depositToBridge } from './evm';

const token = vi.hoisted(() => ({ decimals: vi.fn(), approve: vi.fn(), deposit: vi.fn() }));
vi.mock('ethers', async importOriginal => ({
  ...await importOriginal<typeof import('ethers')>(),
  BrowserProvider: class { async getSigner() { return {}; } },
  Contract: class { constructor() { return token; } },
}));

beforeEach(() => {
  vi.stubGlobal('window', { ethereum: {} });
  vi.clearAllMocks();
});
afterEach(() => { vi.unstubAllGlobals(); });

it('never makes the Ethereum deposit if the submission hold is unavailable', async () => {
  token.decimals.mockResolvedValueOnce(6n);
  token.approve.mockResolvedValue({ wait: async () => {} });
  const reserve = vi.fn().mockRejectedValue(new Error('unresolved deposit'));
  await expect(depositToBridge('bridge', 'token', '1', 'destination', undefined, undefined, reserve)).rejects.toThrow('unresolved deposit');
  expect(token.deposit).not.toHaveBeenCalled();
});

it('stops before approval or deposit if precision is unavailable or invalid', async () => {
  token.decimals.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(99n);
  for (let i = 0; i < 2; i++) {
    await expect(depositToBridge('bridge', 'token', '1.25', 'destination')).rejects.toThrow('verify token decimals');
  }
  expect(token.approve).not.toHaveBeenCalled();
  expect(token.deposit).not.toHaveBeenCalled();
});

it('scales both writes using the verified token precision', async () => {
  token.decimals.mockResolvedValueOnce(6n);
  token.approve.mockResolvedValue({ wait: async () => {} });
  token.deposit.mockResolvedValue({ hash: 'test' });
  await depositToBridge('bridge', 'token', '1.25', 'destination');
  expect(token.approve).toHaveBeenCalledWith('bridge', 1250000n);
  expect(token.deposit).toHaveBeenCalledWith('token', 1250000n, 'destination');
});
