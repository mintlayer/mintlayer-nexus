"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionModal } from './ui/ActionModal';
import { TotpField } from './ui/TotpField';
import { SyncRow, bitcoinService } from './ChainSyncProgress';
import { walletHeaders } from '@/lib/wallet-client';
import { QRCodeSVG } from 'qrcode.react';
import { normalizeSeedInput } from '@/lib/validation';
import { CopyButton } from '@/components/CopyButton';
import AddressSuggestion from '@/components/AddressSuggestion';
import SeedBackupStep from '@/components/SeedBackupStep';
import { suggestAddressCorrection, hrpForNetwork } from '@/lib/bech32-correct';
import type {
  BitcoinStatus,
  BitcoinTransaction,
  BitcoinBalance,
} from '@/lib/bitcoin-wallet';

// ── Types ─────────────────────────────────────────────────────────────────────

interface Overview {
  status: BitcoinStatus | null;
  address: string | null;
  balance: BitcoinBalance | null;
  transactions: BitcoinTransaction[] | null;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init?.body ? { ...(path === '/api/bitcoin/link-seed' ? walletHeaders() : {}), 'Content-Type': 'application/json' } : undefined,
  });
  if (!res.headers.get('content-type')?.includes('application/json')) {
    throw new Error(`Unexpected wallet response (HTTP ${res.status}). Check wallet activity before retrying.`);
  }
  const data = (await res.json()) as T & { ok?: boolean; error?: string; outcome_unknown?: boolean; txid?: string };
  if (data.outcome_unknown) {
    throw new Error(`${data.error ?? 'Check transaction history before sending again.'}${data.txid ? ` Transaction ID: ${data.txid}` : ''}`);
  }
  // Step-up failures also use 401/403. Keep those errors on the form.
  if (res.status === 401 && data.error === 'session_expired') {
    window.location.assign('/login');
    throw new Error('Your session expired - redirecting to login…');
  }
  if (!res.ok || data.ok === false) {
    // Carry the HTTP status: callers distinguish 409 "already exists"
    // (recovery: refresh + show the wallet) from real failures.
    const err = new Error(data.error ?? `Request failed (${res.status})`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Format satoshi amount as BTC with at most 8 decimals, no float math. */
function satsToBtc(sats: string | bigint): string {
  const n = BigInt(sats);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 100_000_000n;
  const frac = (abs % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toString()}${frac ? `.${frac}` : ''}`;
}

const card = 'bg-gray-900 border border-gray-800 rounded-xl p-6';
const input = 'w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';
const primaryBtn = 'rounded-lg bg-mint-700 hover:bg-mint-600 px-4 py-2 text-sm font-semibold text-white transition-colors disabled:opacity-50';

const totpInput = `${input} max-w-[8rem] tracking-[0.3em] text-center`;
// ── Component ─────────────────────────────────────────────────────────────────

export default function BitcoinWallet({
  explorerUrl,
  advancedUi = false,
  isDesktop = false,
}: {
  explorerUrl?: string | null;
  advancedUi?: boolean;
  isDesktop?: boolean;
}) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeIsError, setNoticeIsError] = useState(false);

  const [newMnemonic, setNewMnemonic] = useState<string | null>(null);
  const [seedVerified, setSeedVerified] = useState(false);

  // Create / restore (2FA-gated)
  const [setupTotp, setSetupTotp] = useState('');
  const [createTotp, setCreateTotp] = useState('');
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [setupAction, setSetupAction] = useState<'link' | 'create' | null>(null);
  const [review, setReview] = useState<{ address: string; amount: string; rate: number | null; network: string } | null>(null);
  const [restoreSeed, setRestoreSeed] = useState('');
  // Destructive-action gate: the submit stays disabled until the user types
  // the confirmation phrase - the wallet is then created from the typed seed.
  const [restoreConfirm, setRestoreConfirm] = useState('');
  const [setupError, setSetupError] = useState<string | null>(null);

  // Link to the Mintlayer seed (server-side reveal - words never transit the browser)
  const [linkPassword, setLinkPassword] = useState('');
  const [linkTotp, setLinkTotp] = useState('');
  const [linkScanFromNow, setLinkScanFromNow] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [switchingNodeMode, setSwitchingNodeMode] = useState(false);

  // Send form
  const [sendTo, setSendTo] = useState('');
  const [sendAmount, setSendAmount] = useState('');
  const [sendTotp, setSendTotp] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [checkHistory, setCheckHistory] = useState(false);
  const [sentTxid, setSentTxid] = useState<string | null>(null);
  const [feeSatVb, setFeeSatVb] = useState<number | null>(null);
  const [feeUnavailable, setFeeUnavailable] = useState(false);
  const [addrSuggestion, setAddrSuggestion] = useState<{ corrected: string; fixedChars: number } | null>(null);

  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const later = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    timers.current.push(t);
  }, []);
  useEffect(() => () => { timers.current.forEach(clearTimeout); }, []);

  const refresh = useCallback(async () => {
    try {
      setLoadError(null);
      setOverview(await api<Overview>('/api/bitcoin/overview'));
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // While a scan runs, the read endpoints fail fast (503) and the overview
  // route serves nulls: poll through the scan so balance, history and the
  // receive address fill in as progress lands instead of sitting empty
  // until the user hits refresh manually.
  useEffect(() => {
    if (!overview?.status?.syncing) return;
    const t = setInterval(() => { void refresh(); }, 8000);
    return () => clearInterval(t);
  }, [overview?.status?.syncing, refresh]);

  // Best-effort fee hint for the send form. Re-checked on mount and again
  // right before a send when it is still missing: the node may simply not
  // have been ready yet. When it never arrives, the send proceeds on the
  // BDK default of 1 sat/vB and the form says so instead of doing it
  // silently.
  const fetchFeeEstimate = useCallback(async (): Promise<number | null> => {
    try {
      const r = await api<{ satPerVb: Record<string, number> }>('/api/bitcoin/fee-estimate');
      const fast = r.satPerVb?.['1'] ?? r.satPerVb?.['3'] ?? r.satPerVb?.['6'];
      if (typeof fast === 'number' && fast > 0) {
        setFeeSatVb(fast);
        setFeeUnavailable(false);
        return fast;
      }
    } catch { /* fee hint is optional */ }
    setFeeUnavailable(true);
    return null;
  }, []);

  useEffect(() => { void fetchFeeEstimate(); }, [fetchFeeEstimate]);

  const walletExists = overview?.status?.walletExists ?? false;

  function showNotice(message: string, isError = false) {
    setNotice(message);
    setNoticeIsError(isError);
  }

  // ── Create / restore wallet ─────────────────────────────────────────────────

  async function createWallet(seed?: string) {
    if (busy || switchingNodeMode || newMnemonic) return;
    const code = seed ? setupTotp : createTotp;
    if (!/^\d{6}$/.test(code)) return;
    setCreateTotp('');
    setBusy(true);
    setSetupError(null);
    try {
      const res = await api<{ mnemonic?: string }>('/api/bitcoin/wallet', {
        method: 'POST',
        body: JSON.stringify({ seed: seed ?? null, totp_code: code }),
      });
      setSetupAction(null);
      setRestoreOpen(false);
      setRestoreSeed('');
      setSetupTotp('');
      setRestoreConfirm('');
      // Restores return no mnemonic - only a fresh generate shows the backup step.
      setNewMnemonic(res.mnemonic ?? null);
      setSeedVerified(false);
      if (!res.mnemonic) await refresh();
    } catch (err) {
      // The code may already be burned by this attempt - never leave stale
      // six digits in the field for the user to blindly resubmit.
      setSetupTotp('');
      const status = (err as { status?: number }).status;
      // A prior wallet can exist independently of the submitted seed.
      if (status === 409 && /already exists/i.test((err as Error).message)) {
        setSetupAction(null);
        setRestoreOpen(false);
        setRestoreSeed('');
        setRestoreConfirm('');
        setSetupError(null);
        showNotice(`A Bitcoin wallet already exists. Nexus could not confirm ${seed ? 'restoration' : 'creation'}. Verify the existing wallet and its recovery phrase before receiving funds.`, true);
        await refresh();
      } else {
        setSetupError((err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  }

  /** Derive the BTC wallet from the Mintlayer wallet's own seed. The
   *  mnemonic is read server-side (wallet-rpc → sidecar) and never sent
   *  to the browser; this call only carries the password + 2FA code. */
  async function linkSeed() {
    if (busy || switchingNodeMode || !linkPassword || linkTotp.length !== 6) return;
    setBusy(true);
    setLinkError(null);
    try {
      await api<Record<string, unknown>>('/api/bitcoin/link-seed', {
        method: 'POST',
        body: JSON.stringify({
          password: linkPassword,
          totp_code: linkTotp.trim(),
          ...(linkScanFromNow ? { scan_from_now: true } : {}),
        }),
      });
      setSetupAction(null);
      setLinkPassword('');
      setLinkTotp('');
      showNotice(
        linkScanFromNow
          ? 'BTC wallet linked to your Mintlayer seed (tracking transactions from today onward).'
          : 'BTC wallet linked to your Mintlayer seed. It is now scanning for funds.',
      );
      await refresh();
    } catch (err) {
      setLinkTotp('');
      const status = (err as { status?: number }).status;
      // An existing wallet could have an entirely independent recovery phrase.
      if (status === 409 && /already exists/i.test((err as Error).message)) {
        setSetupAction(null);
        setLinkError(null);
        setLinkPassword('');
        showNotice('A Bitcoin wallet already exists. Nexus cannot confirm it is linked to this Mintlayer seed. Keep its separate recovery phrase.', true);
        await refresh();
      } else {
        setLinkError((err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  }

  /** Desktop 1-click switch between Pruned (~55 GB) and Full Archival (~700 GB) local Bitcoin Core mode. */
  async function switchDesktopBitcoinMode(pruned: boolean) {
    if (!isDesktop || switchingNodeMode || busy || newMnemonic) return;
    setSwitchingNodeMode(true);
    setLinkError(null);
    setSetupError(null);
    showNotice(
      pruned
        ? 'Switching local Bitcoin node to Pruned mode (~55 GB)…'
        : 'Switching local Bitcoin node to Full Archival mode (~700 GB) and restarting bitcoind…',
    );
    const startedAt = Date.now();
    try {
      const res = await fetch('/api/features/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'mode', service: 'bitcoin', pruned }),
      });
      if (res.status !== 202) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `Mode switch failed (${res.status})`);
      }
      // Poll /api/features/status until the desktop supervisor restarts bitcoind + Astro SSR
      let sawRestart = false;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        try {
          const stRes = await fetch('/api/features/status');
          if (!stRes.ok) continue;
          const st = (await stRes.json()) as {
            services?: { bitcoin?: { pending: boolean; lastResult: { ok: boolean; error?: string; at: number | null } | null } };
          };
          const btc = st.services?.bitcoin;
          if (btc && !btc.pending && btc.lastResult?.at && btc.lastResult.at >= startedAt - 5_000) {
            if (!btc.lastResult.ok) {
              throw new Error(btc.lastResult.error ?? 'Failed to switch Bitcoin node mode.');
            }
            window.location.reload();
            return;
          }
          if (sawRestart && btc && !btc.pending) {
            window.location.reload();
            return;
          }
        } catch (pollErr) {
          if (pollErr instanceof Error && pollErr.message.includes('Failed to switch')) {
            throw pollErr;
          }
          // Transient connection drop while Astro SSR restarts with new BITCOIN_PRUNE env
          sawRestart = true;
        }
      }
      window.location.reload();
    } catch (err) {
      setSwitchingNodeMode(false);
      showNotice((err as Error).message, true);
    }
  }

  function submitRestore(e: React.FormEvent) {
    e.preventDefault();
    // Mirror of the disabled-attr gate - requestSubmit() from script bypasses it.
    if (restoreConfirm !== 'I UNDERSTAND') return;
    const seed = normalizeSeedInput(restoreSeed);
    const words = seed.split(/\s+/).filter(Boolean);
    // BIP39 defines 12/15/18/21/24-word mnemonics; the checksum verdict
    // belongs to the sidecar (Mnemonic::parse_in).
    if (![12, 15, 18, 21, 24].includes(words.length)) {
      setSetupError(`A seed phrase has 12, 15, 18, 21 or 24 words - this one has ${words.length}.`);
      return;
    }
    createWallet(seed);
  }

  useEffect(() => {
    if (!restoreOpen || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setRestoreOpen(false);
        setSetupError(null);
        setRestoreConfirm('');
        setRestoreSeed('');
        setSetupTotp('');
      }
      // Light focus trap: keep Tab cycling inside the dialog.
      if (e.key === 'Tab') {
        const nodes = dialogRef.current?.querySelectorAll<HTMLElement>(
          'button, input, textarea, [tabindex]:not([tabindex="-1"])',
        );
        if (!nodes || nodes.length === 0) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.querySelector<HTMLElement>('textarea, input, button')?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [restoreOpen, busy]);

  // ── Sync ────────────────────────────────────────────────────────────────────

  async function triggerSync() {
    setBusy(true);
    try {
      await api('/api/bitcoin/sync', { method: 'POST' });
      showNotice('Sync started - balances refresh in a few seconds.');
      later(refresh, 5000);
    } catch (err) {
      showNotice((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  }

  // ── Send ────────────────────────────────────────────────────────────────────

  async function reviewSend(e: React.FormEvent) {
    e.preventDefault();
    if (busy || checkHistory || review || !overview?.status || offline || overview.status.syncing) return;
    setSendError(null);
    setSentTxid(null);
    if (!sendAmount.trim() || !sendTo.trim()) {
      setSendError('Address and amount are required.');
      return;
    }

    // Typo recovery: checksum failure with a within-2-chars fix offers a
    // suggestion instead of sending. Never auto-replaces the input.
    const hrp = hrpForNetwork('btc', overview?.status?.network ?? '');
    if (hrp) {
      const res = suggestAddressCorrection(sendTo.trim(), hrp, 'btc');
      if (res.status === 'corrected' && res.corrected) {
        setAddrSuggestion({ corrected: res.corrected, fixedChars: res.fixedChars ?? 1 });
        setSendError('Address checksum failed - review the suggested correction.');
        return;
      }
    }

    setBusy(true);
    try {
      const rate = feeSatVb ?? await fetchFeeEstimate();
      setSendTotp('');
      setReview({ address: sendTo.trim(), amount: sendAmount.trim(), rate, network: overview.status.network });
    } finally { setBusy(false); }
  }

  async function submitSend(e: React.FormEvent) {
    e.preventDefault();
    if (!review || busy || checkHistory || sendTotp.length !== 6) return;
    const { address, amount, rate, network } = review;
    setReview(null);
    setSendTotp('');
    if (offline || !overview?.status || overview.status.syncing || network !== overview.status.network ||
        address !== sendTo.trim() || amount !== sendAmount.trim()) {
      setSendError('The payment or wallet status changed. Review the payment again.');
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ txid: string }>('/api/bitcoin/send', {
        method: 'POST',
        body: JSON.stringify({
          address,
          amount_btc: amount,
          totp_code: sendTotp.trim(),
          // The fetched estimate is the real fee rate (fallback: the BDK
          // default of 1 sat/vB, which can sit unconfirmed for days - the
          // form shows a warning whenever this path is taken).
          ...(typeof rate === 'number' ? { fee_rate_sat_vb: rate } : {}),
        }),
      });
      if (!res?.txid) throw new Error('Missing transaction ID.');
      setSentTxid(res.txid);
      setSendTo('');
      setSendAmount('');
      setSendTotp('');
      setAddrSuggestion(null);
      // The sidecar marks spent outputs right after broadcast; this
      // catches the balance/history up fully.
      api('/api/bitcoin/sync', { method: 'POST' }).catch(() => {});
      later(refresh, 4000);
    } catch (err) {
      const status = (err as { status?: number }).status;
      const unknown = !status || status >= 500;
      setCheckHistory(unknown);
      setSendError(unknown
        ? `Broadcast status unknown. Check Bitcoin history before sending again. ${(err as Error).message}`
        : (err as Error).message);
      if (unknown) {
        setOverview(current => current ? { ...current, transactions: null } : null);
        later(refresh, 2000);
      }
      // The code that failed (invalid, expired or already burnt) must not be
      // retried - clear it so the next attempt starts from a fresh entry.
      setSendTotp('');
    } finally {
      setBusy(false);
    }
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  if (loadError && !newMnemonic) {
    return (
      <div className={card}>
        <h2 className="text-base font-semibold text-gray-100 mb-2">Couldn&apos;t load the Bitcoin wallet</h2>
        <p className="text-sm text-red-400 mb-3">{loadError}</p>
        {isDesktop ? (
          <p className="text-sm text-gray-400 mb-4">
            Make sure the Local Bitcoin Node &amp; Wallet switch is turned ON in{' '}
            <a href="/management/settings#optional-services" className="text-mint-400 underline hover:text-mint-300">
              Settings under Optional services
            </a>.
          </p>
        ) : (
          <>
            <p className="text-sm text-gray-400 mb-4">
              If the Bitcoin stack isn&apos;t running, start it from the host:
            </p>
            <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400 mb-4">
              docker compose --profile bitcoin up -d
            </code>
          </>
        )}
        <button onClick={refresh} className={primaryBtn}>Retry</button>
      </div>
    );
  }
  if (!overview) {
    return (
      <div className={card}>
        <p role="status" className="loading-state">Loading Bitcoin wallet</p>
      </div>
    );
  }

  const node = overview.status?.node;
  const offline = !overview.status || !node?.reachable;
  const balance = overview.balance;
  const explorer = explorerUrl ?? null;
  const explorerHost = explorer ? (() => { try { return new URL(explorer).host; } catch { return null; } })() : null;

  return (
    <div className="space-y-6">
      {/* Hot wallet warning */}
      <div className="rounded-lg border border-amber-800 bg-amber-900/20 px-4 py-3 text-amber-300 text-xs">
        This is a hot wallet. Keep only spending money here and back up your recovery phrase.
      </div>

      {/* Node status strip */}
      <div className="rounded-xl border border-gray-800 bg-gray-900 px-5">
        <SyncRow service={bitcoinService({ mintlayer: null, bitcoin: node?.reachable
          ? { height: node.blocks, headers: node.headers, syncing: node.initialBlockDownload || !node.synced } : null }, 'Bitcoin node')} />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-gray-800 py-2 text-sm text-gray-300">
        {overview.status && <span>{overview.status.network}</span>}
        {overview.status?.syncing && (
          <span
            title="The wallet is scanning the chain - balances and history update as it progresses."
            className="text-gray-300"
          >
            Scanning wallet
          </span>
        )}
        {overview.status?.lastSyncError && (
          <span
            title={overview.status.lastSyncError}
            className="break-words text-amber-300"
          >
            sync problem: {overview.status.lastSyncError}
          </span>
        )}
        {node?.reachable && node.pruned && (
          <span
            title={`Pruned node: keeps blocks from #${(node.pruneHeight ?? 0).toLocaleString()} onward. Creating a wallet works normally, but restoring an old seed needs a full node.`}
            className="text-gray-400"
          >
            Pruned node
          </span>
        )}
        <button onClick={refresh} disabled={busy} className="ml-auto text-mint-400 hover:text-mint-300 disabled:opacity-50">
          Refresh
        </button>
        {walletExists && (
          <button onClick={triggerSync} disabled={busy} className="text-mint-400 hover:text-mint-300 disabled:opacity-50">
            Sync wallet
          </button>
        )}
        </div>
      </div>

      {offline && (
        <div className={card}>
          <h2 className="text-base font-semibold text-gray-100 mb-2">Bitcoin node is not running</h2>
          {isDesktop ? (
            <p className="text-sm text-gray-400">
              Turn ON the Local Bitcoin Node &amp; Wallet in{' '}
              <a href="/management/settings#optional-services" className="text-mint-400 underline hover:text-mint-300">
                Settings under Optional services
              </a>{' '}
              or wait a few seconds while <code className="font-mono text-xs text-gray-300">bitcoind</code> initializes.
            </p>
          ) : (
            <>
              <p className="text-sm text-gray-400 mb-3">
                Start the optional Bitcoin stack from the host:
              </p>
              <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400">
                docker compose --profile bitcoin up -d
              </code>
            </>
          )}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${
            noticeIsError
              ? 'border-red-800 bg-red-950/50 text-red-300'
              : 'border-mint-700 bg-mint-900/20 text-mint-300'
          }`}
        >
          {notice}
        </div>
      )}

      {/* ── No wallet yet ─────────────────────────────────────────────────────── */}
      {overview.status && !walletExists && !newMnemonic && (
        <div className="space-y-4">
        <div className={card}>
          <h2 className="text-base font-semibold text-gray-100 mb-2">Use my Mintlayer seed</h2>
          <p className="text-sm text-gray-400 mb-4">
            Use your Mintlayer recovery phrase for Bitcoin. The phrase stays on this machine.
          </p>
          {node?.pruned && (
            <div className="mb-4 rounded-lg border border-amber-700/60 bg-amber-950/30 p-3.5 text-xs text-amber-200 space-y-2.5">
              <p className="font-medium text-amber-100">
                Your Bitcoin node is running in Pruned mode (~55 GB — keeps recent blocks only).
              </p>
              <p className="text-amber-200/85">
                Choose how you want to link this seed:
              </p>
              <label className="flex items-start gap-2.5 cursor-pointer rounded-md border border-amber-800/60 bg-gray-900/60 p-2.5 hover:border-amber-600/70 transition-colors">
                <input
                  id="btc-link-scan-from-now"
                  type="checkbox"
                  checked={linkScanFromNow}
                  onChange={(e) => {
                    setLinkScanFromNow(e.target.checked);
                    setLinkError(null);
                  }}
                  className="mt-0.5 w-4 h-4 rounded border-gray-600 bg-gray-800 text-mint-600 focus:ring-mint-500"
                />
                <span className="text-gray-200">
                  <span className="font-semibold">This seed has no prior Bitcoin history</span> — keep Pruned mode (~55 GB) and track BTC transactions from today onward.
                  <span className="block text-[11px] text-gray-400 mt-0.5">
                    Pick this if you just created this wallet or never received BTC on this seed before today.
                  </span>
                </span>
              </label>
              {isDesktop ? (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-amber-200/80">
                    Already hold older BTC on this seed? Switch to a full archival node to download &amp; scan from block 0:
                  </span>
                  <button
                    type="button"
                    disabled={busy || switchingNodeMode}
                    onClick={() => void switchDesktopBitcoinMode(false)}
                    className="rounded-lg border border-amber-600/80 bg-amber-900/40 hover:bg-amber-800/50 px-3 py-1.5 text-xs font-medium text-amber-100 transition-colors disabled:opacity-50"
                  >
                    {switchingNodeMode ? 'Switching to Full Node…' : 'Switch to Full Archival Node (~700 GB)'}
                  </button>
                </div>
              ) : (
                <p className="text-[11px] text-amber-200/80">
                  If this seed holds older BTC received in the past, switch your host Bitcoin node to full archival mode (<code className="font-mono">BITCOIN_PRUNE=0</code>, <code className="font-mono">BITCOIN_TXINDEX=1</code>) and resync before linking.
                </p>
              )}
            </div>
          )}
          <button type="button" aria-haspopup="dialog" className={primaryBtn} disabled={busy || switchingNodeMode}
            onClick={() => { setLinkError(null); setSetupAction('link'); }}>Link Mintlayer seed</button>
          {setupAction === 'link' && (
          <ActionModal title="Link Mintlayer seed" busy={busy} onClose={() => { setLinkPassword(''); setLinkTotp(''); setLinkError(null); setSetupAction(null); }}>
          <p>{linkScanFromNow ? 'Only transactions from today onward will be tracked.' : 'Scan the full chain for transactions received by this seed.'}</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void linkSeed();
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="btc-link-password" className="block text-xs text-gray-400 mb-1">Mintlayer wallet password</label>
              <input
                id="btc-link-password"
                type="password"
                value={linkPassword}
                onChange={(e) => setLinkPassword(e.target.value)}
                autoComplete="current-password"
                className={`${input} max-w-md`}
              />
            </div>
            <div>
              <label htmlFor="btc-link-totp" className="block text-xs text-gray-400 mb-1">2FA code</label>
              <input
                id="btc-link-totp"
                value={linkTotp}
                onChange={(e) => setLinkTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                inputMode="numeric"
                autoComplete="one-time-code"
                className={totpInput}
              />
              <p className="mt-1 text-xs text-gray-500">Moving key material requires a fresh authenticator code.</p>
            </div>
            {linkError && <p role="alert" className="text-sm text-red-400">{linkError}</p>}
            <button type="submit" disabled={busy || switchingNodeMode || linkTotp.length !== 6 || linkPassword === ''} className={primaryBtn}>
              {busy ? 'Linking…' : 'Link BTC wallet to my Mintlayer seed'}
            </button>
          </form>
          </ActionModal>)}
          <p className="mt-3 text-xs text-gray-500">
            {node?.pruned && linkScanFromNow
              ? 'Pruned mode: the BTC wallet will track transactions from today onward.'
              : 'Full-history mode scans the entire chain so coins received before today are found too.'}
          </p>
        </div>

        {advancedUi && (
        <div className={card}>
          <h2 className="text-base font-semibold text-gray-100 mb-2">Independent Bitcoin wallet</h2>
          <p className="text-sm text-gray-400 mb-4">
            Use a <span className="text-gray-200 font-medium">different seed phrase</span> for the BTC wallet (12, 15, 18, 21 or 24 words).
            The words are then stored by the BTC sidecar on this machine.
          </p>
          <button onClick={() => { setCreateTotp(''); setRestoreOpen(true); setSetupError(null); setRestoreConfirm(''); }} disabled={busy || switchingNodeMode} className={`${primaryBtn} mb-4`}>
            Restore from seed
          </button>
          <button type="button" aria-haspopup="dialog" className="ml-2 min-h-11 px-3 text-sm text-mint-400" disabled={busy || switchingNodeMode}
            onClick={() => { setSetupError(null); setSetupAction('create'); }}>Create independent wallet</button>
          {setupAction === 'create' && (
          <ActionModal title="Create independent wallet" busy={busy} onClose={() => { setCreateTotp(''); setSetupError(null); setSetupAction(null); }}>
            <p>This wallet has its own recovery phrase. Your Mintlayer phrase cannot restore it.</p>
            <label htmlFor="btc-create-totp" className="block text-xs text-gray-400 mb-1">2FA code for new wallet</label>
            <input id="btc-create-totp" value={createTotp} inputMode="numeric" autoComplete="one-time-code"
              onChange={e => setCreateTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
              maxLength={6} disabled={busy} className={`${totpInput} block mb-3`} />
            <button onClick={() => createWallet()} disabled={busy || switchingNodeMode || createTotp.length !== 6}
              className="rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-300 hover:bg-gray-800 transition-colors disabled:opacity-50">
              Create new wallet
            </button>
            {setupError && <p role="alert" className="text-sm text-red-400">{setupError}</p>}
          </ActionModal>)}
        </div>
        )}
        </div>
      )}

      {/* ── One-time seed display (generated wallet only) ────────────────────── */}
      {newMnemonic && (
        <div className={card}>
          <SeedBackupStep
            mnemonic={newMnemonic}
            walletPath="Bitcoin hot wallet (bdk sidecar on this machine)"
            recoverHint="one-time-only"
            onVerified={() => setSeedVerified(true)}
          />
          <button
            onClick={() => { setOverview(null); setNewMnemonic(null); setSeedVerified(false); refresh(); }}
            disabled={!seedVerified}
            title={seedVerified ? undefined : 'Verify your phrase to continue - it is never shown again.'}
            className={`${primaryBtn} mt-4 disabled:opacity-40 disabled:cursor-not-allowed`}
          >
            {seedVerified ? 'Continue' : 'Verify your phrase to continue'}
          </button>
        </div>
      )}

      {/* ── Restore modal ────────────────────────────────────────────────────── */}
      {restoreOpen && (
        <div
          ref={dialogRef}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Restore BTC wallet from seed"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) {
              setRestoreOpen(false);
              setRestoreSeed('');
              setSetupError(null);
              setSetupTotp('');
              setRestoreConfirm('');
            }
          }}
        >
          <div className={`${card} w-full max-w-lg max-h-[90vh] overflow-y-auto`}>
            <h2 className="text-base font-semibold text-gray-100 mb-2">Restore from seed phrase</h2>
            <p className="text-sm text-gray-400 mb-3">
              Enter your seed phrase (12, 15, 18, 21 or 24 words). It is stored by the BTC sidecar on this machine.
            </p>
            {node?.pruned && (
              <div className="mb-3 rounded-lg border border-amber-700/60 bg-amber-950/40 p-3 text-xs text-amber-200 space-y-2">
                <p>
                  Restoring an existing BTC seed requires a <span className="font-semibold">Full Archival node (~700 GB)</span> so old transactions are not missed; your node is currently in Pruned mode.
                </p>
                {isDesktop && (
                  <button
                    type="button"
                    disabled={busy || switchingNodeMode}
                    onClick={() => void switchDesktopBitcoinMode(false)}
                    className="rounded-lg border border-amber-600/80 bg-amber-900/40 hover:bg-amber-800/50 px-3 py-1.5 text-xs font-medium text-amber-100 transition-colors disabled:opacity-50"
                  >
                    {switchingNodeMode ? 'Switching to Full Node…' : 'Switch to Full Archival Node (~700 GB)'}
                  </button>
                )}
              </div>
            )}
            <form onSubmit={submitRestore} className="space-y-3">
              <div>
                <label htmlFor="btc-restore-seed" className="block text-xs text-gray-400 mb-1">Seed phrase</label>
                <textarea
                  id="btc-restore-seed"
                  value={restoreSeed}
                  onChange={(e) => setRestoreSeed(e.target.value)}
                  rows={3}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="word1 word2 …"
                  className={`${input} resize-none`}
                />
                <p className="mt-1 text-xs text-gray-500">
                  {restoreSeed.trim() ? restoreSeed.trim().split(/\s+/).length : 0} words
                </p>
              </div>
              <div>
                <label htmlFor="btc-restore-totp" className="block text-xs text-gray-400 mb-1">2FA code</label>
                <input
                  id="btc-restore-totp"
                  value={setupTotp}
                  onChange={(e) => setSetupTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  className={totpInput}
                />
              </div>
              <div>
                <label htmlFor="btc-restore-confirm" className="block text-xs text-gray-400 mb-1">
                  Type <span className="font-mono font-semibold text-red-400">I UNDERSTAND</span> - this creates the BTC wallet from this seed phrase
                </label>
                <input
                  id="btc-restore-confirm"
                  value={restoreConfirm}
                  onChange={(e) => setRestoreConfirm(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="I UNDERSTAND"
                  className={input}
                />
              </div>
              {setupError && <p role="alert" className="text-sm text-red-400">{setupError}</p>}
              <div className="flex gap-2 pt-1">
                <button type="submit" disabled={busy || switchingNodeMode || setupTotp.length !== 6 || restoreConfirm !== 'I UNDERSTAND'} className={primaryBtn}>
                  {busy ? 'Restoring…' : 'Restore wallet'}
                </button>
                <button
                  type="button"
                  onClick={() => { setRestoreOpen(false); setRestoreSeed(''); setSetupTotp(''); setSetupError(null); setRestoreConfirm(''); }}
                  disabled={busy}
                  className="rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-300 hover:bg-gray-800 transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── Wallet ────────────────────────────────────────────────────────────── */}
      {overview.status && walletExists && !newMnemonic && (
        <>
          {/* Balance - the sidecar's "immature" bucket (unmatured coinbase
              rewards) is intentionally not shown: it only applies to mined
              rewards, which wallet users never receive. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className={card}>
              <p className="text-sm text-gray-300 mb-1">Confirmed balance</p>
              <p className="text-2xl font-semibold text-gray-100">
                {balance ? satsToBtc(balance.confirmed) : '-'} <span className="text-sm font-normal text-gray-500">BTC</span>
              </p>
            </div>
            <div className={card}>
              <p className="text-sm text-gray-300 mb-1">Pending balance</p>
              <p className="text-2xl font-semibold text-gray-100">
                {balance ? satsToBtc(BigInt(balance.trustedPending) + BigInt(balance.untrustedPending)) : '-'} <span className="text-sm font-normal text-gray-500">BTC</span>
              </p>
            </div>
          </div>

          {/* Receive + Send */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className={card}>
              <h2 className="text-base font-semibold text-gray-100 mb-4">Receive</h2>
              {overview.address ? (
                <div className="flex flex-col items-center gap-4">
                  {/* White card + default colors: inverted QRs are rejected by
                      some scanners - keep parity with the ML receive modal. */}
                  <div className="rounded-xl bg-white p-3">
                    <QRCodeSVG value={overview.address} size={140} />
                  </div>
                  <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400 break-all text-center">
                    {overview.address}
                  </code>
                  <CopyButton value={overview.address} title="Copy address" />
                  {explorer && (
                    <a
                      href={`${explorer}/address/${overview.address}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-gray-500 hover:text-mint-400 transition-colors"
                    >
                      View in explorer
                    </a>
                  )}
                </div>
              ) : overview.status?.walletLoaded ? (
                <p className="text-sm text-gray-500">Wallet is loading…</p>
              ) : (
                <div className="text-sm text-yellow-300 space-y-2">
                  <p>
                    {overview.status?.loadError ??
                      'Wallet file exists but could not be loaded.'}
                  </p>
                  {!overview.status?.loadError && (
                    <p>
                      {isDesktop
                        ? 'Try Sync wallet. If the problem persists, restart Bitcoin under Optional services in Settings.'
                        : 'Try Sync, and if it persists restart the bitcoin wallet service (docker compose --profile bitcoin up -d).'}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className={card}>
              <h2 className="text-base font-semibold text-gray-100 mb-4">Send</h2>
              {sentTxid && (
                <div role="status" className="mb-4 px-3 py-2 rounded-lg border border-emerald-800 bg-emerald-950/50 text-emerald-300 text-sm">
                  Transaction submitted: <code className="font-mono text-xs break-all">{sentTxid}</code>{' '}
                  <CopyButton value={sentTxid} title="Copy transaction id" />
                  {explorer && (
                    <>
                      {' '}
                      <a href={`${explorer}/tx/${sentTxid}`} target="_blank" rel="noopener noreferrer" className="underline hover:text-emerald-200">
                        View transaction
                      </a>
                    </>
                  )}
                </div>
              )}
              {sendError && (
                <div role="alert" className="mb-4 px-3 py-2 rounded-lg border border-red-800 bg-red-950/50 text-red-300 text-sm">{sendError}</div>
              )}
              {checkHistory && overview.transactions && !overview.status.syncing && !overview.status.lastSyncError && !offline && node?.synced && (
                <label className="block mb-3 text-amber-300 text-sm">
                  <input type="checkbox" onChange={() => setCheckHistory(false)} /> I checked Bitcoin history and verified this payment was not sent.
                </label>
              )}
              <form onSubmit={reviewSend} className="space-y-3">
                <div>
                  <label htmlFor="btc-send-to" className="block text-xs text-gray-400 mb-1">To address</label>
                  <input
                    id="btc-send-to"
                    value={sendTo}
                    onChange={e => { setSendTo(e.target.value); setAddrSuggestion(null); }}
                    placeholder="bc1…"
                    className={input}
                    autoComplete="off"
                    spellCheck={false}
                    required
                  />
                </div>
                {addrSuggestion && (
                  <AddressSuggestion
                    corrected={addrSuggestion.corrected}
                    fixedChars={addrSuggestion.fixedChars}
                    onAccept={() => { setSendTo(addrSuggestion.corrected); setAddrSuggestion(null); }}
                    onDismiss={() => setAddrSuggestion(null)}
                  />
                )}
                <div>
                  <label htmlFor="btc-send-amount" className="block text-xs text-gray-400 mb-1">Amount (BTC)</label>
                  <input
                    id="btc-send-amount"
                    value={sendAmount}
                    onChange={e => setSendAmount(e.target.value)}
                    placeholder="0.005"
                    inputMode="decimal"
                    pattern="\d{1,8}(\.\d{1,8})?"
                    className={input}
                    autoComplete="off"
                    required
                  />
                  {feeSatVb !== null && (
                    <p className="mt-1 text-xs text-gray-500">Fee rate: ~{feeSatVb} sat/vB (used for this send)</p>
                  )}
                  {feeUnavailable && (
                    <p className="mt-1 text-xs text-amber-400" role="note">
                      Fee estimate unavailable - the wallet default of 1 sat/vB will be used, which can confirm slowly.
                    </p>
                  )}
                </div>
                <button
                  type="submit"
                  disabled={busy || checkHistory || overview.status?.syncing || offline}
                  title={
                    offline
                      ? 'The bitcoin node is unreachable - start the bitcoin stack and retry.'
                      : overview.status?.syncing
                        ? 'A wallet scan is running - sending is paused until it finishes.'
                        : undefined
                  }
                  className={`${primaryBtn} w-full disabled:opacity-40 disabled:cursor-not-allowed`}
                >
                  {overview.status?.syncing ? 'Waiting for wallet sync' : busy ? 'Processing payment' : 'Review payment'}
                </button>
              </form>
              {review && <ActionModal title="Review Bitcoin payment" onClose={() => { setReview(null); setSendTotp(''); }}>
                <p className="break-all">Send <strong>{review.amount} BTC</strong> on {review.network} to <code>{review.address}</code></p>
                <p>{review.rate === null ? 'Fee estimate unavailable. The default of 1 sat/vB may confirm slowly.' : `Fee rate: ${review.rate} sat/vB`}</p>
                <p className="text-amber-300">You cannot reverse this payment.</p>
                <form onSubmit={submitSend} className="space-y-4">
                  <TotpField value={sendTotp} onChange={setSendTotp} />
                  <button type="submit" className={`${primaryBtn} w-full`} disabled={busy || offline || checkHistory || overview.status.syncing || sendTotp.length !== 6}>Send {review.amount} BTC</button>
                </form>
              </ActionModal>}
            </div>
          </div>

          {/* Transactions */}
          <div className={card}>
            <h2 className="text-base font-semibold text-gray-100 mb-4">Transactions</h2>
            {!overview.transactions ? (
              <p role="status" className="text-sm text-amber-300">Bitcoin history unavailable. Refresh after syncing. Do not repeat a payment based on missing history.</p>
            ) : overview.transactions.length === 0 ? (
              overview.status?.syncing ? (
                <p className="text-sm text-gray-500">Wallet is scanning - history appears as the scan progresses.</p>
              ) : (
                <p className="text-sm text-gray-500">No transactions yet.</p>
              )
            ) : (
              <div className="divide-y divide-gray-800">
                {overview.transactions.map(tx => {
                  const received = BigInt(tx.received) > BigInt(tx.sent);
                  const amount = BigInt(tx.received) - BigInt(tx.sent);
                  return (
                    <div key={tx.txid} className="relative flex items-center justify-between py-2.5 gap-3 focus-within:bg-gray-800/50">
                      <div className="min-w-0">
                        <p className="text-sm text-gray-200">
                          {received ? '+' : ''} {satsToBtc(amount.toString())} BTC
                        </p>
                        {explorer ? (
                          <a
                            href={`${explorer}/tx/${tx.txid}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block text-xs text-gray-400 font-mono truncate hover:text-mint-400 transition-colors after:absolute after:inset-0 after:content-['']"
                            title={explorerHost ? `View on ${explorerHost}` : 'View in explorer'}
                          >
                            {tx.txid}
                          </a>
                        ) : (
                          <p className="text-xs text-gray-500 font-mono truncate">{tx.txid}</p>
                        )}
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`text-xs ${tx.confirmed ? 'text-gray-400' : 'text-yellow-400'}`}>
                          {tx.confirmed ? 'Confirmed' : 'Pending'}
                        </p>
                        {tx.height !== null && <p className="text-xs text-gray-500">#{tx.height.toLocaleString()}</p>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
