import { useEffect, useRef, useState } from 'react';

export interface PostWalletServicesStepProps {
  /** How the Mintlayer wallet was just initialized on /setup. */
  walletOrigin: 'create' | 'import' | 'upload';
  seedStored?: boolean;
  walletPath?: string;
  btcNote?: string;
  selectionUnconfirmed?: boolean;
  indexerAlreadyEnabled: boolean;
  bitcoinAlreadyEnabled: boolean;
  featureEnablerAvailable: boolean;
  isDesktop: boolean;
  defaultNetwork?: 'mainnet' | 'testnet' | 'regtest';
  /** Test hook for navigation; defaults to window.location.assign. */
  onNavigate?: (url: string) => void;
}

interface FeatureServiceState {
  enabled: boolean;
  pending: boolean;
  lastResult: { ok: boolean; at: number | null; error?: string } | null;
}

interface FeatureStatusResponse {
  ok: boolean;
  available: boolean;
  services: Record<string, FeatureServiceState | undefined>;
}

export default function PostWalletServicesStep({
  walletOrigin,
  seedStored,
  walletPath,
  btcNote,
  selectionUnconfirmed,
  indexerAlreadyEnabled,
  bitcoinAlreadyEnabled,
  featureEnablerAvailable,
  isDesktop,
  defaultNetwork = 'mainnet',
  onNavigate,
}: PostWalletServicesStepProps) {
  // Local Indexer defaults to ON (lightweight, powers DEX/tokens/NFTs).
  // Bitcoin Core defaults to OFF so users don't unexpectedly download 55–700 GB unless they opt in.
  const canControl = featureEnablerAvailable;
  const [indexerOn, setIndexerOn] = useState<boolean>(indexerAlreadyEnabled || canControl);
  const [bitcoinOn, setBitcoinOn] = useState<boolean>(bitcoinAlreadyEnabled);
  // Brand-new seeds have no historical BTC before today, so Pruned (~55 GB) is safe & compact.
  // Imported/uploaded wallets may hold historical BTC, so Full Node (~700 GB) is pre-selected by default.
  const [bitcoinPruned, setBitcoinPruned] = useState<boolean>(walletOrigin === 'create');
  const [totpCode, setTotpCode] = useState<string>('');
  const [phase, setPhase] = useState<'choose' | 'applying'>('choose');
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showBackgroundEscape, setShowBackgroundEscape] = useState<boolean>(false);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const escapeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const navigate = (url: string) => {
    if (onNavigate) onNavigate(url);
    else window.location.assign(url);
  };

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      if (escapeTimerRef.current) clearTimeout(escapeTimerRef.current);
    };
  }, []);

  const willEnableIndexer = canControl && !indexerAlreadyEnabled && indexerOn;
  const willEnableBitcoin = canControl && !bitcoinAlreadyEnabled && bitcoinOn;
  const needsTotp = !isDesktop && (willEnableIndexer || willEnableBitcoin);

  function buildCtaLabel(): string {
    if (willEnableIndexer && willEnableBitcoin) {
      return 'Enable indexer and Bitcoin';
    }
    if (willEnableIndexer) {
      return 'Enable indexer';
    }
    if (willEnableBitcoin) {
      return 'Enable Bitcoin';
    }
    return 'Open dashboard';
  }

  function originBannerTitle(): string {
    if (walletOrigin === 'create') return 'Backup verified — your Mintlayer wallet is ready';
    if (walletOrigin === 'import') return 'Wallet imported successfully';
    return 'Wallet opened successfully';
  }

  async function handleContinue(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);

    const services: Array<
      | { service: 'indexer' }
      | { service: 'bitcoin'; network: 'mainnet' | 'testnet' | 'regtest'; pruned: boolean }
    > = [];

    if (willEnableIndexer) {
      services.push({ service: 'indexer' });
    }
    if (willEnableBitcoin) {
      services.push({
        service: 'bitcoin',
        network: defaultNetwork,
        pruned: bitcoinPruned,
      });
    }

    if (services.length === 0) {
      navigate('/');
      return;
    }

    const trimmedTotp = totpCode.trim();
    if (needsTotp && !/^\d{6}$/.test(trimmedTotp)) {
      setErrorMsg('Enter a fresh 6-digit authenticator code to start the selected services.');
      return;
    }

    setPhase('applying');
    setStatusNote(
      isDesktop
        ? 'Starting selected local services on 127.0.0.1…'
        : 'Queueing service startup…',
    );
    const startedAt = Date.now();

    try {
      const res = await fetch('/api/features/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          services,
          ...(needsTotp ? { totp_code: trimmedTotp } : {}),
        }),
      });

      if (res.status !== 202) {
        let message = `Could not start services (${res.status})`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) message = body.error;
        } catch {
          /* keep fallback */
        }
        setTotpCode('');
        setPhase('choose');
        setStatusNote(null);
        setErrorMsg(message);
        return;
      }
    } catch {
      setTotpCode('');
      setPhase('choose');
      setStatusNote(null);
      setErrorMsg('Network error while contacting the local server. Please try again.');
      return;
    }

    // Reveal a non-blocking escape link if container pulls or first-run DB init take more than 6s.
    escapeTimerRef.current = setTimeout(() => {
      setShowBackgroundEscape(true);
    }, 6000);

    const requestedNames = services.map((s) => s.service);
    let consecutiveFailures = 0;

    pollTimerRef.current = setInterval(async () => {
      try {
        const res = await fetch('/api/features/status');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        consecutiveFailures = 0;
        const data = (await res.json()) as FeatureStatusResponse;

        const failed: string[] = [];
        let allDone = true;

        for (const name of requestedNames) {
          const svc = data.services?.[name];
          if (!svc) {
            allDone = false;
            continue;
          }
          if (svc.enabled) {
            continue;
          }
          if (svc.pending) {
            allDone = false;
            continue;
          }
          const isFresh =
            svc.lastResult !== null &&
            svc.lastResult.at !== null &&
            svc.lastResult.at >= startedAt - 60_000;
          if (!isFresh) {
            allDone = false;
            continue;
          }
          if (!svc.lastResult!.ok) {
            failed.push(`${name}: ${svc.lastResult!.error ?? 'startup failed'}`);
          }
        }

        if (failed.length > 0) {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          if (escapeTimerRef.current) clearTimeout(escapeTimerRef.current);
          setPhase('choose');
          setStatusNote(null);
          setShowBackgroundEscape(false);
          setTotpCode('');
          setErrorMsg(failed.join(' · '));
          return;
        }

        if (allDone) {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          if (escapeTimerRef.current) clearTimeout(escapeTimerRef.current);
          navigate('/');
        } else {
          setStatusNote(
            isDesktop
              ? 'Initializing local daemons and restarting interface…'
              : 'Starting containers in the background…',
          );
        }
      } catch {
        consecutiveFailures += 1;
        // When web-gui restarts to apply new INDEXER_ENABLED / BITCOIN_ENABLED env vars,
        // 1-3 transient connection resets are expected before it comes back up.
        setStatusNote('Reconnecting as the interface reloads with your active services…');
        if (!isDesktop && consecutiveFailures >= 6) {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          if (escapeTimerRef.current) clearTimeout(escapeTimerRef.current);
          navigate('/');
        }
      }
    }, isDesktop ? 1200 : 2500);
  }

  if (selectionUnconfirmed) {
    return (
      <div role="alert" className="max-w-xl space-y-3 rounded-xl border border-amber-700 p-5 text-amber-200">
        <p>The wallet file was created, but its selection could not be saved. Keep your recovery phrase and do not repeat setup.</p>
        <p className="break-all font-mono">{walletPath}</p>
        <a className="underline" href="/management/wallet">Check the wallet in Settings before using it</a>
      </div>
    );
  }

  return (
    <div className="max-w-5xl space-y-6">
      {/* Wallet initialized confirmation banner */}
      <div role="status" className="text-sm text-gray-300">
        <p>{originBannerTitle()}</p>
        {walletPath && (
          <p className="mt-1.5 text-xs text-gray-400">
            Wallet file: <span className="font-mono text-gray-300 break-all">{walletPath}</span>
            {walletOrigin === 'create' && (seedStored ? (
              <span className="block">You can view your seed phrase later in Wallet settings.</span>
            ) : (
              <span className="block text-amber-300">This wallet cannot show your seed phrase again. Keep your written backup safe.</span>
            ))}
          </p>
        )}
        {btcNote && <p className="mt-1.5 text-xs text-mint-300">{btcNote}</p>}
      </div>

      {/* Heading */}
      <div>
        <h1 className="text-2xl font-semibold text-gray-100">Choose local services</h1>
        <p className="mt-1 text-sm text-gray-400">You can change these choices later in Settings.</p>
      </div>

      {!canControl && !indexerAlreadyEnabled && !bitcoinAlreadyEnabled && (
        <div
          role="note"
          className="rounded-lg border border-amber-800/70 bg-amber-950/30 px-4 py-3 text-xs text-amber-300"
        >
          Automatic service toggling is not mounted on this host deployment. You can proceed to the dashboard now
          and start optional profiles from the host CLI whenever needed.
        </div>
      )}

      <form onSubmit={handleContinue} className="space-y-6">
        {/* ── Two side-by-side service cards ─────────────────────────────────── */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* ── BOX 1: LOCAL BLOCKCHAIN INDEXER ──────────────────────────────── */}
          <div
            data-testid="onboarding-box-indexer"
            className="rounded-xl border border-gray-800 bg-gray-900 p-5"
          >
            <div className="flex items-start justify-between gap-4 mb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold text-gray-100">Local Blockchain Indexer</h2>
                  {indexerAlreadyEnabled && (
                    <span className="text-sm text-mint-400">Active</span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <span className={`text-xs font-semibold ${indexerOn ? 'text-mint-400' : 'text-gray-500'}`}>
                  {indexerOn ? 'ON' : 'OFF'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-label="Activate Local Blockchain Indexer"
                  aria-checked={indexerOn}
                  disabled={phase === 'applying' || indexerAlreadyEnabled || !canControl}
                  onClick={() => setIndexerOn((v) => !v)}
                  data-testid="onboarding-indexer-switch"
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-mint-500 focus:ring-offset-2 focus:ring-offset-gray-900 disabled:opacity-50 disabled:cursor-not-allowed ${
                    indexerOn ? 'bg-mint-600' : 'bg-gray-700'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                      indexerOn ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>
            </div>

            <p className="text-sm text-gray-300">The indexer scans Mintlayer blocks on this device for token, NFT and trading data. It uses additional disk space and memory. You can send, receive and stake ML without it.</p>
          </div>

          {/* ── BOX 2: LOCAL BITCOIN NODE & WALLET ───────────────────────────── */}
          <div
            data-testid="onboarding-box-bitcoin"
            className="rounded-xl border border-gray-800 bg-gray-900 p-5"
          >
            <div className="flex items-start justify-between gap-4 mb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold text-gray-100">Bitcoin Node &amp; Wallet</h2>
                  {bitcoinAlreadyEnabled && (
                    <span className="text-sm text-mint-400">Active</span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <span className={`text-xs font-semibold ${bitcoinOn ? 'text-mint-400' : 'text-gray-500'}`}>
                  {bitcoinOn ? 'ON' : 'OFF'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-label="Activate Bitcoin Node and Wallet"
                  aria-checked={bitcoinOn}
                  disabled={phase === 'applying' || bitcoinAlreadyEnabled || !canControl}
                  onClick={() => setBitcoinOn((v) => !v)}
                  data-testid="onboarding-bitcoin-switch"
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-mint-500 focus:ring-offset-2 focus:ring-offset-gray-900 disabled:opacity-50 disabled:cursor-not-allowed ${
                    bitcoinOn ? 'bg-mint-600' : 'bg-gray-700'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                      bitcoinOn ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="space-y-4 mt-2 flex-1">
              <p className="text-sm text-gray-300">Bitcoin Core downloads the Bitcoin blockchain to verify transactions locally. The first sync can take hours or days. Choose full storage to restore an existing wallet.</p>

              {/* Storage mode selector when turning Bitcoin ON */}
              {bitcoinOn && !bitcoinAlreadyEnabled && canControl && (
                <div className="rounded-lg border border-gray-800 bg-gray-950/60 p-3 space-y-2">
                  <p className="text-xs font-medium text-gray-300">Bitcoin storage mode</p>
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="radio"
                      name="bitcoin_storage_mode"
                      checked={bitcoinPruned}
                      disabled={phase === 'applying'}
                      onChange={() => setBitcoinPruned(true)}
                      className="mt-0.5 accent-mint-600"
                    />
                    <span className="text-xs text-gray-300 leading-relaxed">
                      <strong className="text-gray-100">Pruned node (~55 GB)</strong>

                      <span className="block text-gray-500">
                        Keeps recent blocks only. Ideal for fresh wallets; cannot rescan historical BTC from an old seed.
                      </span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="radio"
                      name="bitcoin_storage_mode"
                      checked={!bitcoinPruned}
                      disabled={phase === 'applying'}
                      onChange={() => setBitcoinPruned(false)}
                      className="mt-0.5 accent-mint-600"
                    />
                    <span className="text-xs text-gray-300 leading-relaxed">
                      <strong className="text-gray-100">Full archival node (~700 GB)</strong>

                      <span className="block text-gray-500">
                        Keeps all blocks &amp; <code className="font-mono">txindex=1</code>. Required if your seed
                        received BTC in the past.
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </div>


          </div>
        </div>

        {/* ── Docker 2FA step-up (only when !isDesktop and enabling >=1 service) ── */}
        {needsTotp && (
          <div className="rounded-xl border border-gray-800 bg-gray-900 p-4 max-w-md space-y-2">
            <label htmlFor="onboarding-totp" className="block text-xs font-medium text-gray-300">
              Authenticator code (2FA)
            </label>
            <input
              id="onboarding-totp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              disabled={phase === 'applying'}
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="w-40 rounded-lg bg-gray-800 border border-gray-700 px-3 py-2 text-sm text-center font-mono tracking-[0.35em] text-gray-100 placeholder:text-gray-600 focus:outline-none focus:ring-2 focus:ring-mint-600"
            />
            <p className="text-xs text-gray-500">
              Starting host containers requires a fresh 6-digit code. If your app still shows the code you just used to
              set up the wallet, wait a few seconds for the next code.
            </p>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="rounded-lg border border-red-700 bg-red-900/30 px-4 py-3 text-sm text-red-300 flex flex-wrap items-center justify-between gap-3"
          >
            <span>
              <strong className="font-semibold">Could not activate service:</strong> {errorMsg}
            </span>
            <button
              type="button"
              onClick={() => navigate('/')}
              className="text-xs font-medium text-gray-200 underline hover:text-white shrink-0"
            >
              Skip setup and open dashboard
            </button>
          </div>
        )}

        {statusNote && (
          <div
            role="status"
            className="rounded-lg border border-mint-700/60 bg-mint-900/20 px-4 py-3 text-sm text-mint-300 flex flex-wrap items-center justify-between gap-3"
          >
            <span className="inline-flex items-center gap-2.5">
              <span className="inline-block h-4 w-4 rounded-full border-2 border-mint-400 border-t-transparent animate-spin" />
              {statusNote}
            </span>
            {showBackgroundEscape && (
              <button
                type="button"
                onClick={() => navigate('/')}
                className="text-xs font-medium text-mint-200 underline hover:text-white"
              >
                Open dashboard while services start
              </button>
            )}
          </div>
        )}

        {/* ── Footer actions ──────────────────────────────────────────────────── */}
        <div className="flex flex-wrap items-center gap-4">
          <button
            type="submit"
            disabled={phase === 'applying' || (needsTotp && totpCode.trim().length !== 6)}
            data-testid="onboarding-continue-btn"
            className="rounded-lg bg-mint-700 hover:bg-mint-600 disabled:opacity-50 disabled:cursor-not-allowed px-6 py-2.5 text-sm font-semibold text-white transition-colors"
          >
            {phase === 'applying' ? 'Activating services…' : buildCtaLabel()}
          </button>
        </div>
      </form>
    </div>
  );
}
