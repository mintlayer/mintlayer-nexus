import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/wallet-rpc', () => ({ rpcCall: vi.fn() }));
vi.mock('@/lib/bitcoin-wallet', () => ({ getBitcoinStatus: vi.fn(), isBitcoinEnabled: vi.fn() }));

import { rpcCall } from '@/lib/wallet-rpc';
import { getBitcoinStatus, isBitcoinEnabled, type BitcoinStatus } from '@/lib/bitcoin-wallet';

const bitcoin = {
  ok: true,
  node: { reachable: true, blocks: 200, headers: 500, initialBlockDownload: true, synced: false },
} as BitcoinStatus;

async function get(path = '') {
  const { GET } = await import('./sync-progress');
  return GET({ url: new URL(`https://local.test/api/sync-progress${path}`) } as never);
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.mocked(isBitcoinEnabled).mockReturnValue(true);
  vi.mocked(rpcCall).mockResolvedValue({ best_block_height: 75, is_initial_block_download: true });
  vi.mocked(getBitcoinStatus).mockResolvedValue(bitcoin);
});

describe('GET /api/sync-progress', () => {
  it('gets only node metadata and never queues a Mintlayer wallet call', async () => {
    const response = await get();
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({ mintlayer: { height: 75, syncing: true },
      bitcoin: { height: 200, headers: 500, syncing: true } });
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith('node_chainstate_info', {}, { timeoutMs: 3500 });
  });

  it('still reports Mintlayer when Bitcoin is down or disabled', async () => {
    vi.mocked(getBitcoinStatus).mockRejectedValue(new Error('unreachable'));
    expect(await (await get()).json()).toEqual({ mintlayer: { height: 75, syncing: true }, bitcoin: null });
    vi.mocked(getBitcoinStatus).mockClear();
    vi.mocked(isBitcoinEnabled).mockReturnValue(false);
    expect(await (await get()).json()).toEqual({ mintlayer: { height: 75, syncing: true }, bitcoin: null });
    expect(getBitcoinStatus).not.toHaveBeenCalled();
  });

  it('can poll only Bitcoin without adding load to Mintlayer', async () => {
    expect(await (await get('?chain=bitcoin')).json()).toEqual({ mintlayer: null,
      bitcoin: { height: 200, headers: 500, syncing: true } });
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('coalesces concurrent status reads from multiple dashboard tabs', async () => {
    await Promise.all([get(), get(), get()]);
    expect(rpcCall).toHaveBeenCalledTimes(1);
    expect(getBitcoinStatus).toHaveBeenCalledTimes(1);
  });
});
