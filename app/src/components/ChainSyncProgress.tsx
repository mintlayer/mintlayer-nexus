import { useEffect, useState } from 'react';
import type { DashboardSyncProgress, MintlayerSyncProgress } from '@/lib/dashboard-sync';

export function validHeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// undefined: first reading pending. null: the last check failed.
export function useSyncProbe<T>(url: string | null, interval = 15_000) {
  const [data, setData] = useState<T | null>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (document.hidden) return;
        const response = await fetch(url, {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error('Status unavailable');
        const result = await response.json();
        if (!controller.signal.aborted) setData(result ?? null);
      } catch {
        if (!controller.signal.aborted) setData(null);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, interval);
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, interval]);
  return data;
}

export interface SyncService {
  label: string;
  state: 'Checking' | 'Unavailable' | 'Syncing' | 'In sync' | 'Waiting for node';
  height?: number;
  target?: number;
}

export function chainService(label: string, status: MintlayerSyncProgress | null | undefined, target?: number): SyncService {
  if (status === undefined) return { label, state: 'Checking' };
  if (!validHeight(status?.height) || typeof status.syncing !== 'boolean') return { label, state: 'Unavailable' };
  return { label, height: status.height, state: status.syncing ? 'Syncing' : 'In sync', target };
}

export function bitcoinService(data: DashboardSyncProgress | null | undefined, label = 'Bitcoin'): SyncService {
  if (data === undefined) return { label, state: 'Checking' };
  const node = data?.bitcoin;
  if (!node || !validHeight(node.headers) || typeof node.syncing !== 'boolean') return { label, state: 'Unavailable' };
  return chainService(label, { ...node, syncing: node.syncing || node.height !== node.headers }, node.headers);
}

export function progressOf({ state, height, target }: SyncService) {
  if (state !== 'Syncing' || !validHeight(height) || !validHeight(target) || target <= height) return null;
  return Math.min(99, Math.floor(height / target * 100));
}

export function SyncBar({ service }: { service: SyncService }) {
  const value = progressOf(service);
  if (value === null) return null;
  return <progress aria-label={service.label} max={100} value={value}
    className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-gray-800 [&::-webkit-progress-bar]:bg-gray-800 [&::-webkit-progress-value]:bg-mint-400 [&::-moz-progress-bar]:bg-mint-400" />;
}

export function SyncRow({ service }: { service: SyncService }) {
  const { label, state, height, target } = service;
  const percent = progressOf(service);
  return (
    <div className="py-3 text-sm tabular-nums">
      <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 sm:grid-cols-[1fr_auto_9rem]">
        <span className="font-medium text-gray-200">{label}</span>
        <span className="col-span-2 row-start-2 sm:col-span-1 sm:row-start-auto text-xs text-gray-400">
          {height !== undefined && <>Block <span>{height.toLocaleString('en-US')}</span></>}
          {percent !== null && target !== undefined && ` of ${target.toLocaleString('en-US')}`}
        </span>
        <span className={`col-start-2 row-start-1 sm:col-start-auto sm:row-start-auto text-right ${state === 'Unavailable' ? 'text-amber-300' : state === 'In sync' ? 'text-mint-400' : 'text-gray-300'}`}>
          {percent === null ? state : `${percent}%`}
        </span>
      </div>
      {percent !== null && <div className="mt-2"><SyncBar service={service} /></div>}
    </div>
  );
}

// During initial download the wallet must not be queried or opened.
export default function ChainSyncProgress({ bitcoinEnabled, initialMintlayer }: {
  bitcoinEnabled: boolean;
  initialMintlayer: MintlayerSyncProgress | null;
}) {
  const data = useSyncProbe<DashboardSyncProgress>('/api/sync-progress');
  const tip = useSyncProbe<{ height: number }>('/api/chain-tip', 60_000);
  const mintlayer = data === undefined ? initialMintlayer ?? undefined : data?.mintlayer ?? null;
  const node = chainService('Mintlayer node', mintlayer, tip?.height);
  return (
    <section className="mb-6 rounded-xl border border-gray-800 bg-gray-900 px-4 py-2" aria-label="Initial sync">
      <SyncRow service={node} />
      {bitcoinEnabled && <SyncRow service={bitcoinService(data, 'Bitcoin node')} />}
      <p className="border-t border-gray-800 py-3 text-sm text-gray-300" role="status">
        {node.state === 'In sync'
          ? <a className="text-mint-400 underline" href="/">Open dashboard</a>
          : 'Wallet and trading become available when Mintlayer finishes syncing.'}
      </p>
    </section>
  );
}
