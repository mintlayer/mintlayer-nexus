import { getBitcoinStatus } from '@/lib/bitcoin-wallet';
import { rpcCall, type ChainstateInfo } from '@/lib/wallet-rpc';

export interface MintlayerSyncProgress {
  height: number;
  syncing: boolean;
}

export interface BitcoinSyncProgress extends MintlayerSyncProgress {
  headers: number;
}

export interface DashboardSyncProgress {
  mintlayer: MintlayerSyncProgress | null;
  bitcoin: BitcoinSyncProgress | null;
}

const PROBE_TIMEOUT_MS = 3500;
const PROBE_CACHE_MS = 5000;

// The status is the same for every session. A refresh or several open tabs
// should not send a burst of duplicate requests to a node that is still syncing.
function shareProbe<T>(probe: () => Promise<T>) {
  let result: Promise<T> | undefined;
  let refreshAt = 0;
  return () => {
    const now = Date.now();
    if (!result || now >= refreshAt) {
      refreshAt = now + PROBE_CACHE_MS;
      result = probe();
    }
    return result;
  };
}

function validHeight(height: unknown): height is number {
  return typeof height === 'number' && Number.isSafeInteger(height) && height >= 0;
}

export const readMintlayerSync = shareProbe(async (): Promise<MintlayerSyncProgress | null> => {
  try {
    // This method goes directly to the node, bypassing the wallet worker.
    const chain = await rpcCall<ChainstateInfo>('node_chainstate_info', {}, { timeoutMs: PROBE_TIMEOUT_MS });
    if (!validHeight(chain.best_block_height) || typeof chain.is_initial_block_download !== 'boolean') return null;
    return { height: chain.best_block_height, syncing: chain.is_initial_block_download };
  } catch {
    return null;
  }
});

export const readBitcoinSync = shareProbe(async (): Promise<BitcoinSyncProgress | null> => {
  try {
    const { ok, node } = await getBitcoinStatus({ timeoutMs: PROBE_TIMEOUT_MS });
    if (!ok || !node?.reachable || !validHeight(node.blocks) || !validHeight(node.headers)
      || typeof node.synced !== 'boolean' || typeof node.initialBlockDownload !== 'boolean') return null;
    return { height: node.blocks, headers: node.headers, syncing: node.initialBlockDownload || !node.synced };
  } catch {
    return null;
  }
});
