import { useEffect, useId, useState } from 'react';
import { rpc } from '@/lib/client-rpc';
import { CopyButton } from './CopyButton';
import type { DashboardSyncProgress } from '@/lib/dashboard-sync';
import { bitcoinService, chainService, progressOf, SyncBar, SyncRow, useSyncProbe, validHeight, type SyncService } from './ChainSyncProgress';

interface Props {
  initialWalletHeight: number;
  initialWalletBlockId?: string;
  nodeVersion?: string | null;
  peerCount?: number | null;
  initialNodeHeight: number;
  initialIsSyncing: boolean;
  indexerEnabled?: boolean;
  bitcoinEnabled?: boolean;
}

type NodeState = { best_block_height: number; is_initial_block_download: boolean };
type IndexerState = { up: boolean; height: number | null; nodeUp?: boolean; nodeHeight?: number; synced?: boolean };

function useLocalHeights(props: Props) {
  const [local, setLocal] = useState<{ node: NodeState | null; wallet: number | null; blockId?: string }>({
    node: { best_block_height: props.initialNodeHeight, is_initial_block_download: props.initialIsSyncing },
    wallet: props.initialWalletHeight, blockId: props.initialWalletBlockId,
  });
  useEffect(() => {
    let active = true;
    let reading = false;
    let queued = false;
    const update = async () => {
      if (!active || document.hidden) return;
      if (reading) {
        // A new block can arrive after the node or wallet has already replied.
        // Catch up once the pair settles, without starting overlapping reads.
        queued = true;
        return;
      }
      reading = true;
      queued = false;
      const [node, wallet] = await Promise.all([
        rpc<NodeState>('node_chainstate_info').catch(() => null),
        rpc<{ height: number; id: string }>('wallet_best_block').catch(() => null),
      ]);
      reading = false;
      if (!active) return;
      setLocal({ node: node ?? null, wallet: wallet?.height ?? null, blockId: wallet?.id });
      if (queued) void update();
    };
    const stream = new EventSource('/api/block-stream');
    stream.onmessage = event => {
      try {
        if (JSON.parse(event.data).type === 'NewBlock') void update();
      } catch { /* Ignore malformed events. */ }
    };
    // The wallet can catch up without a new block, or the stream can disconnect.
    const timer = setInterval(update, 30_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      active = false;
      clearInterval(timer);
      stream.close();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return local;
}

function follower(label: string, height: number | null, target: number | undefined, tolerance: number): SyncService {
  if (!validHeight(height)) return { label, state: 'Unavailable' };
  if (!validHeight(target)) return { label, state: 'Waiting for node', height };
  return { label, height, target, state: target - height > tolerance ? 'Syncing' : 'In sync' };
}

function indexerService(data: IndexerState | null | undefined, nodeHeight?: number): SyncService {
  if (data === undefined) return { label: 'Indexer', state: 'Checking' };
  if (data?.up !== true || data.nodeUp === false) return { label: 'Indexer', state: 'Unavailable' };
  const target = validHeight(data.nodeHeight) ? data.nodeHeight : nodeHeight;
  const row = follower('Indexer', data.height, target, 2);
  if (data.synced === false && row.state === 'In sync') row.state = 'Syncing';
  return row;
}

export default function SyncStatus(props: Props) {
  const { indexerEnabled = true, bitcoinEnabled = false } = props;
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const { node, wallet, blockId } = useLocalHeights(props);
  const tip = useSyncProbe<{ height: number }>('/api/chain-tip', 60_000);
  const indexer = useSyncProbe<IndexerState>(indexerEnabled ? '/api/indexer-status' : null);
  const bitcoin = useSyncProbe<DashboardSyncProgress>(bitcoinEnabled ? '/api/sync-progress?chain=bitcoin' : null);
  const height = node?.best_block_height;
  const localNode = validHeight(height) && typeof node?.is_initial_block_download === 'boolean'
    ? { height, syncing: node.is_initial_block_download || (validHeight(tip?.height) && tip.height > height + 1) }
    : null;
  const services = [chainService('Node', localNode, tip?.height), follower('Wallet', wallet, localNode?.height, 1)];
  if (indexerEnabled) services.push(indexerService(indexer, localNode?.height));
  if (bitcoinEnabled) services.push(bitcoinService(bitcoin));

  const unavailable = services.filter(s => s.state === 'Unavailable');
  const syncing = services.filter(s => s.state === 'Syncing');
  const ready = services.every(s => s.state === 'In sync');
  const current = syncing.length === 1 && !unavailable.length ? syncing[0] : null;
  const percent = current && progressOf(current);
  const summary = ready ? 'All services in sync'
    : unavailable.length === 1 ? `${unavailable[0].label} unavailable`
    : unavailable.length ? `${unavailable.length} services unavailable`
    : current ? `${current.label} syncing`
    : syncing.length ? `${syncing.length} services syncing` : 'Checking sync status';
  const names = services.map(({ label }) => label === 'Wallet' || label === 'Indexer' ? label.toLowerCase() : label);

  return (
    <section aria-label="Sync status" className="relative mb-6 rounded-xl border border-gray-800 bg-gray-900 text-sm">
      <button type="button" aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(value => !value)}
        className="flex w-full min-h-16 sm:min-h-12 items-center gap-3 rounded-xl px-4 py-2 text-left hover:bg-gray-800/60 focus-visible:outline-2 focus-visible:outline-mint-400">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
          className={`shrink-0 ${ready ? 'text-mint-400' : unavailable.length ? 'text-amber-300' : 'text-gray-400'}`}>
          <circle cx="12" cy="12" r="9" />
          <path d={ready ? 'm8 12 3 3 5-6' : unavailable.length ? 'M12 8v5m0 3v.01' : 'M12 7v5l3 2'} />
        </svg>
        <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <span aria-live="polite" className="font-medium text-gray-100">{summary}{!expanded && percent !== null && <span className="ml-2 tabular-nums">{percent}%</span>}</span>
          <span className="text-xs text-gray-400">{names.slice(0, -1).join(', ')} and {names[names.length - 1]}</span>
        </span>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={`shrink-0 text-gray-400 ${expanded ? 'rotate-180' : ''}`}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {!expanded && current && <div className="absolute inset-x-4 bottom-0"><SyncBar service={current} /></div>}
      <div id={detailsId} hidden={!expanded} className="mx-4 border-t border-gray-800 divide-y divide-gray-800">
        {expanded && services.map(service => <SyncRow key={service.label} service={service} />)}
        {expanded && (props.nodeVersion || props.peerCount != null || blockId) && (
          <dl className="flex flex-wrap gap-x-6 gap-y-2 py-3 text-xs text-gray-400">
            {props.nodeVersion && <div className="flex gap-2"><dt>Node version</dt><dd className="text-gray-200">{props.nodeVersion}</dd></div>}
            {props.peerCount != null && <div className="flex gap-2"><dt>Connected peers</dt><dd className="text-gray-200">{props.peerCount}</dd></div>}
            {blockId && <div className="w-full"><dt>Wallet block ID</dt>
              <dd className="flex items-center gap-2 text-gray-300"><code className="break-all">{blockId}</code><CopyButton value={blockId} title="Copy block ID" /></dd>
            </div>}
          </dl>
        )}
      </div>
    </section>
  );
}
