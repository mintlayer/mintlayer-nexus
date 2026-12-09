import { useEffect, useState } from 'react';
import type { BitcoinSyncProgress, DashboardSyncProgress, MintlayerSyncProgress } from '@/lib/dashboard-sync';

interface Props {
  bitcoinEnabled: boolean;
  // Passing null explicitly means the dashboard has not confirmed Mintlayer's
  // state yet. Omitting it selects the Bitcoin-only mode on the full dashboard.
  initialMintlayer?: MintlayerSyncProgress | null;
}

const POLL_MS = 15_000;

export default function ChainSyncProgress({ bitcoinEnabled, initialMintlayer }: Props) {
  const showMintlayer = initialMintlayer !== undefined;
  const [mintlayer, setMintlayer] = useState(initialMintlayer ?? null);
  const [bitcoin, setBitcoin] = useState<BitcoinSyncProgress | null>(null);
  const [tip, setTip] = useState<number | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const url = showMintlayer ? '/api/sync-progress' : '/api/sync-progress?chain=bitcoin';

    const poll = async () => {
      try {
        if (document.hidden) return;
        const response = await fetch(url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error('Sync status unavailable');
        const status: DashboardSyncProgress = await response.json();
        if (controller.signal.aborted) return;
        if (showMintlayer) setMintlayer(status.mintlayer);
        if (bitcoinEnabled) setBitcoin(status.bitcoin);
        setChecked(true);
      } catch {
        if (controller.signal.aborted) return;
        if (showMintlayer) setMintlayer(null);
        if (bitcoinEnabled) setBitcoin(null);
        setChecked(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, POLL_MS);
      }
    };

    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [showMintlayer, bitcoinEnabled]);

  useEffect(() => {
    if (!showMintlayer) return;
    const controller = new AbortController();
    const readTip = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch('/api/chain-tip', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
        });
        if (!res.ok) return;
        const { height } = await res.json();
        if (!controller.signal.aborted && Number.isSafeInteger(height) && height > 0) setTip(height);
      } catch { /* Public tip is optional; keep showing local height. */ }
    };
    void readTip();
    const timer = setInterval(readTip, 60_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [showMintlayer]);

  const mintlayerReady = mintlayer?.syncing === false;

  return (
    <section className="rounded-xl bg-gray-900 border border-gray-800 p-5 mb-6 space-y-5" aria-labelledby="chain-sync-title">
      <div>
        <h2 id="chain-sync-title" className="text-base font-semibold text-gray-100">
          {showMintlayer ? 'Node sync progress' : 'Bitcoin sync progress'}
        </h2>
        {showMintlayer && !mintlayerReady && (
          <p className="mt-1 text-sm text-gray-400">Wallet and trading menus are hidden until the Mintlayer node finishes its initial sync.</p>
        )}
      </div>
      {showMintlayer && <NodeRow label="Mintlayer node" status={mintlayer} target={tip} checked={checked} />}
      {bitcoinEnabled && <NodeRow label="Bitcoin node" status={bitcoin} target={bitcoin?.headers ?? null} checked={checked} />}
      {showMintlayer && mintlayerReady && (
        <p className="text-sm text-gray-300" role="status">
          Mintlayer is ready.{' '}
          <a className="text-mint-400 underline" href="/">Open dashboard</a>
          {bitcoin?.syncing && ' · Bitcoin will continue syncing in the background.'}
        </p>
      )}
    </section>
  );
}

function NodeRow({ label, status, target, checked }: {
  label: string;
  status: MintlayerSyncProgress | null;
  target: number | null;
  checked: boolean;
}) {
  const estimate = status && status.syncing && target !== null && target > status.height ? target : null;
  const progress = !status ? undefined : !status.syncing ? 100
    : estimate !== null ? Math.floor(status.height / estimate * 100) : undefined;
  const caption = !status ? (checked ? 'Status unavailable · retrying' : 'Checking status…')
    : !status.syncing ? 'In sync' : progress === undefined ? 'Syncing · progress estimate unavailable' : `${progress}%`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
        <span className="font-medium text-gray-100">{label}</span>
        <span className="text-gray-400">{caption}</span>
      </div>
      {status && (
        <>
          <progress aria-label={label} max={100} value={progress}
            className="block h-2 w-full appearance-none overflow-hidden rounded-full bg-gray-800 [&::-webkit-progress-bar]:bg-gray-800 [&::-webkit-progress-value]:bg-mint-400 [&::-moz-progress-bar]:bg-mint-400" />
          <p className="font-mono text-xs text-gray-400">
            {status.height.toLocaleString()} blocks{estimate !== null && ` / ${estimate.toLocaleString()} ${label === 'Bitcoin node' ? 'known headers' : 'estimated tip'}`}
          </p>
        </>
      )}
    </div>
  );
}
