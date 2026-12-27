"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { accountPath, type AccountContext, type WalletAccount } from '@/lib/accounts';
import { ActionModal } from './ui/ActionModal';
import { SyncRow } from './ChainSyncProgress';
import {
  createBridgeSdk,
  deriveProgress,
  loadInFlight,
  saveInFlight,
  clearInFlight,
  IN_FLIGHT_EVENT,
  PROGRESS_POLL_MS,
  DEPOSIT_CONFIRMATIONS,
  getSubscribeUrl,
  isEthTxHash,
  isTxHashLike,
  validateMintlayerAddress,
  type BridgeConfig,
  type BridgeFees,
  type BridgeRequestDetail,
  type BridgeProgress,
  type InFlightBridge,
} from '@/lib/bridge-sdk';
import {
  connectMetaMask,
  depositToBridge,
  formatUnits,
  getConnectedAccount,
  getTokenBalanceBase,
  hasEthereumProvider,
  normalizeEvmRejection,
  parseUnits,
  switchChain,
} from '@/lib/evm';
import { suggestAddressCorrection, hrpForNetwork } from '@/lib/bech32-correct';
import { rpc } from '@/lib/client-rpc';
import { walletHeaders } from '@/lib/wallet-client';
import { isPositiveDecimal } from '@/lib/validation';
import { validateEvmAddress } from '@/lib/bridge-sdk/addresses';
import {
  fetchUsdPrices,
  resolveTokenMetadata,
  sanitizeTokenMetadata,
  tickerToPriceId,
  toGatewayUrl,
  type TokenMetadata,
} from '@/lib/bridge-sdk';
import { CopyButton } from '@/components/CopyButton';
import type { TokenInfo as WalletRpcTokenInfo } from '@/lib/wallet-rpc';
import BridgeTokenPicker, { type PickerAsset } from '@/components/BridgeTokenPicker';
import BridgeHistorySection from '@/components/BridgeHistorySection';
import { useBridgeSubmission } from './useBridgeSubmission';
import { appendHistory, updateHistoryStatus } from '@/lib/bridge-sdk/bridge-history';
import { ethExplorerBase, mlExplorerBase } from '@/lib/bridge-sdk/explorers';
import AddressSuggestion from '@/components/AddressSuggestion';
const sdk = createBridgeSdk();

/** Phases owned by an in-flight submission - a stale tracked-bridge poll
 *  must never overwrite them (see pollTracked). */
const SUBMIT_PHASES: ReadonlySet<string> = new Set(['approve', 'deposit', 'signing', 'submitting']);

/** Consecutive poll failures before the status card gives up. */
const POLL_FAILURE_LIMIT = 5;

type Direction = 'e2m' | 'm2e';
type Phase =
  | 'idle'
  | 'approve'
  | 'deposit'
  | 'signing'
  | 'submitting'
  | 'polling'
  | 'done'
  | 'failed'
  | 'manual';

interface Asset {
  ticker: string;
  /** Undefined for native ML (no ML-side token id - e2m only for now). */
  mlTokenId?: string;
  ethAddress?: string;
  maxAmountPerRequest?: string;
}

const card = 'bg-gray-900 border border-gray-800 rounded-xl p-6';
const input =
  'w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';
const primaryBtn =
  'w-full rounded-lg bg-mint-700 hover:bg-mint-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const totpInput = `${input} max-w-[8rem] tracking-[0.3em] text-center`;

/** Fixed-point decimal total: fixed + amount × pct/100, at 18-digit scale. */
function totalFee(fixed: string, amount: string, pctPercent: string): string | null {
  try {
    const toScaled = (s: string): bigint | null => {
      const t = s.trim().replace(/%\s*$/, '');
      if (!/^\d+(\.\d+)?$/.test(t)) return null;
      const [i, f = ''] = t.split('.');
      return BigInt(i + (f + '0'.repeat(18)).slice(0, 18));
    };
    const S = 10n ** 18n;
    const f = toScaled(fixed);
    const a = toScaled(amount);
    const p = toScaled(pctPercent);
    if (f === null || a === null || p === null) return null;
    const total = f + (a * p) / (100n * S); // pct is a percentage: /100 overall
    // format at scale 18, trim trailing zeros
    const whole = total / S;
    const frac = (total % S).toString().padStart(18, '0').replace(/0+$/, '');
    return `${whole.toString()}${frac ? `.${frac}` : ''}`;
  } catch {
    return null;
  }
}

/** Sepolia is the only non-mainnet flavor the bridge agents deploy to. */
function chainForFlavor(flavor: string): { id: string; params: Record<string, unknown> } | null {
  if (flavor === 'sepolia') {
    return {
      id: '0xaa36a7',
      params: {
        chainName: 'Sepolia Testnet',
        nativeCurrency: { name: 'Sepolia ETH', symbol: 'SEP', decimals: 18 },
        rpcUrls: ['https://sepolia.infura.io/v3/'],
        blockExplorerUrls: ['https://sepolia.etherscan.io'],
      },
    };
  }
  return { id: '0x1', params: {} };
}

/** Progress steps shown on the tracked-bridge card. */
const PROGRESS_STEP_LABELS = [
  'Request submitted',
  'Deposit seen - waiting for confirmations',
  'Deposit confirmed',
  'Agents processing the payout',
  'Completed',
];

interface IndexerStatus {
  up: boolean;
  nodeUp: boolean;
  height: number | null;
  nodeHeight: number | null;
  synced: boolean;
}

function accountTitle({ index, name }: WalletAccount) {
  return `Account ${index}${name?.trim() ? ` — ${name.trim()}` : ''}`;
}

export default function BridgePanel({
  context,
  indexerEnabled = false,
  isDesktop: isDesktopProp = false,
  readOnly: endpointsDiffer = false,
}: {
  context?: AccountContext;
  readOnly?: boolean;
  indexerEnabled?: boolean;
  isDesktop?: boolean;
}) {
  const isDesktop =
    isDesktopProp ||
    (typeof document !== 'undefined' && document.body?.dataset?.runtime === 'desktop');
  const metamaskInstalled = hasEthereumProvider();
  // Inside the native desktop WebView window browser extensions cannot be installed;
  // hide the Ethereum Wallet block there and default to Mintlayer -> Ethereum (which
  // signs natively via the local Mintlayer wallet). When the user opens the local
  // loopback URL in Chrome/Brave/Firefox where MetaMask IS installed, `metamaskInstalled`
  // is true and the full Ethereum -> Mintlayer deposit flow unlocks automatically.
  const hideEthWalletBlock = isDesktop && !metamaskInstalled;

  const [config, setConfig] = useState<BridgeConfig | null>(null);
  const [fees, setFees] = useState<BridgeFees | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);

  const [direction, setDirection] = useState<Direction>(() =>
    hideEthWalletBlock ? 'm2e' : 'e2m',
  );
  const [openingSystemBrowser, setOpeningSystemBrowser] = useState(false);
  const [assetTicker, setAssetTicker] = useState<string>('');
  const [amount, setAmount] = useState('');
  const [receiver, setReceiver] = useState('');
  const [receiverSuggestion, setReceiverSuggestion] = useState<{ corrected: string; fixedChars: number } | null>(null);
  const [bridgeTotp, setBridgeTotp] = useState('');
  const [review, setReview] = useState<{ key: string; summary: string; replacesTracking: boolean } | null>(null);
  const [reviewHold, setReviewHold] = useState(false);

  const [ethAccount, setEthAccount] = useState<string | null>(null);
  // ethBalances map lives with the other display maps (below the assets memo).
  const [connecting, setConnecting] = useState(false);
  const [choice, setChoice] = useState('');
  const scopeKey = JSON.stringify([context?.walletId, context?.network, context?.scope, context?.accounts.length]);
  const selected = context?.scope === 'all' ? choice : context?.scope?.toString();
  const mlAccount = context?.accounts.find(item => String(item.index) === selected);
  const account = mlAccount?.index;
  const addressRequest = useRef(0);
  const [addressLoading, setAddressLoading] = useState(false);
  const [indexerStatus, setIndexerStatus] = useState<IndexerStatus | null>(null);
  const [indexerError, setIndexerError] = useState(false);

  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  // Tracked (in-flight) bridge - persisted so a refresh restores the card.
  const [tracked, setTracked] = useState<InFlightBridge | null>(() => loadInFlight());
  const [trackedProgress, setTrackedProgress] = useState<BridgeProgress | null>(null);
  const [trackedRequest, setTrackedRequest] = useState<BridgeRequestDetail | null>(null);
  const [historyToken, setHistoryToken] = useState(0);
  const wsThrottleRef = useRef(0);
  // Synchronous double-submit guard: between the confirm dialog and the first
  // setPhase the async submits leave `busy` false, so the button alone can't
  // stop a double click from creating two deposits.
  const submittingRef = useRef(false);
  const submission = useBridgeSubmission();
  // Mirror of `phase` for stable-identity callbacks (pollTracked): lets
  // them read the current submit phase without re-subscribing effects.
  const submitPhaseRef = useRef<Phase>('idle');
  const pollFailuresRef = useRef(0);
  const [pollUnavailable, setPollUnavailable] = useState(false);
  useEffect(() => {
    submitPhaseRef.current = phase;
  }, [phase]);

  // ── Bridge config + fees ────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [cfg, feeTable] = await Promise.all([sdk.getConfig(), sdk.getFees()]);
        if (cancelled) return;
        if (cfg.network_type !== 'mainnet' || !cfg.eth_flavor_specific_config?.['']) {
          throw new Error('Bridge configuration does not match this mainnet wallet. Deposits are disabled.');
        }
        setConfig(cfg);
        setFees(feeTable);
        const tickers = Object.keys(cfg.ml_tokens ?? {});
        setAssetTicker((prev) => prev || tickers[0] || '');
      } catch (err) {
        if (!cancelled) setConfigError((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ── Own ML address (receive side for E2M) ───────────────────────────────────
  // Only the draft belongs to this account. Tracking and the installation-wide
  // deposit hold must survive a change of account, including an unknown outcome.
  useLayoutEffect(() => { setChoice(''); }, [scopeKey]);
  useLayoutEffect(() => {
    addressRequest.current++;
    setAddressLoading(false);
    setAmount('');
    setReceiver('');
    setReceiverSuggestion(null);
    closeReview();
  }, [scopeKey, account]);

  function matchesPage() {
    const page = document.body.dataset;
    return context && page.walletId === context.walletId && page.network === context.network;
  }

  async function useMlAddress() {
    if (account == null) return;
    const id = ++addressRequest.current;
    setAddressLoading(true);
    setReceiver('');
    setReceiverSuggestion(null);
    setError(null);
    try {
      if (!matchesPage()) throw new Error();
      const result = await rpc<{ address: string; used: boolean; purpose: string }[]>(
        'address_show', { account, include_change_addresses: false },
      );
      if (id !== addressRequest.current) return;
      const first = result.find(a => a.purpose === 'Receive' && !a.used) ?? result.find(a => a.purpose === 'Receive');
      if (!matchesPage() || !first?.address) throw new Error();
      setReceiver(first.address);
    } catch {
      if (id === addressRequest.current) setError('Could not load your receive address. Refresh and verify the active wallet before continuing.');
    } finally {
      if (id === addressRequest.current) setAddressLoading(false);
    }
  }

  // ── Indexer readiness gate ──────────────────────────────────────────────────
  const loadIndexerStatus = useCallback(() => {
    if (!indexerEnabled) return;
    fetch('/api/indexer-status')
      .then((r) => {
        if (!r.ok) throw new Error(`indexer-status ${r.status}`);
        return r.json() as Promise<IndexerStatus>;
      })
      .then((s) => {
        setIndexerStatus(s);
        setIndexerError(false);
      })
      .catch(() => setIndexerError(true));
  }, [indexerEnabled]);

  useEffect(() => {
    loadIndexerStatus();
    const t = setInterval(loadIndexerStatus, 10_000);
    return () => clearInterval(t);
  }, [loadIndexerStatus]);

  const indexerReady = !indexerEnabled || indexerStatus?.synced === true;

  // ── MetaMask session restore ────────────────────────────────────────────────
  useEffect(() => {
    getConnectedAccount().then(setEthAccount);
  }, []);

  const assets: Asset[] = useMemo(() => {
    if (!config) return [];
    const network = config.network_type === 'mainnet' ? '' : 'sepolia';
    const flavorCfg = config.eth_flavor_specific_config?.[network];
    const tokenConfig = flavorCfg?.token_config ?? {};
    // Union of the ML-side token list and the ETH-side per-token config:
    // native ML appears only in the ETH-side config (wrapped on Ethereum),
    // so keying off ml_tokens alone hides it.
    const tickers = Array.from(
      new Set([...Object.keys(config.ml_tokens ?? {}), ...Object.keys(tokenConfig)]),
    ).filter((t) => config.ml_tokens[t] || tokenConfig[t]?.address);
    return tickers.map((ticker) => ({
      ticker,
      mlTokenId: config.ml_tokens[ticker],
      ethAddress: tokenConfig[ticker]?.address,
      maxAmountPerRequest: tokenConfig[ticker]?.max_amount_per_request,
    }));
  }, [config]);

  const networkType = config?.network_type ?? 'mainnet';
  const flavor = networkType === 'mainnet' ? '' : 'sepolia';
  const sourceChain = direction === 'e2m' ? `Ethereum${flavor ? `-${flavor}` : ''}` : 'Mintlayer';
  const destinationChain = direction === 'e2m' ? 'Mintlayer' : `Ethereum${flavor ? `-${flavor}` : ''}`;
  const asset = assets.find((a) => a.ticker === assetTicker) ?? null;
  const assetFees = fees?.[assetTicker];
  const directionFees = direction === 'e2m' ? assetFees?.to_ml : assetFees?.to_eth;

  // ── Display metadata + USD prices (strictly display-only) ────────────────
  // Null prototype: a hostile config ticker must not be able to touch
  // Object.prototype ('__proto__', 'constructor', …).
  const [metaMap, setMetaMap] = useState<Record<string, TokenMetadata | null>>(() => {
    const initial: Record<string, TokenMetadata | null> = Object.create(null);
    // Native ML has no on-chain token_id — use the bundled Mintlayer Nexus mark
    // (mirrors bridge-frontend's ML_COIN_LOGO).
    initial.ml = { name: 'Mintlayer', symbol: 'ML', icon: '/mintlayer-nexus-m-icon.svg' };
    return initial;
  });
  const [usdPrices, setUsdPrices] = useState<Record<string, number | null>>(
    () => Object.create(null),
  );
  const [ethBalances, setEthBalances] = useState<Record<string, string | null>>(
    () => Object.create(null),
  );
  // Exact base units + decimals per asset, parallel to ethBalances: the
  // fraction buttons must truncate in integer land (float math at 18 dp
  // can round ABOVE the balance and guarantee a deposit revert).
  const [ethBalanceBase, setEthBalanceBase] = useState<
    Record<string, { raw: bigint; decimals: number } | null>
  >(() => Object.create(null));

  useEffect(() => {
    let cancelled = false;
    const missing = assets.filter((a) => a.mlTokenId && !(a.ticker in metaMap));
    if (missing.length === 0) return;

    async function resolveOne(tokenId: string): Promise<TokenMetadata | null> {
      const viaApi = await resolveTokenMetadata(tokenId);
      if (viaApi) return viaApi;
      // Direct local node-daemon chainstate fallback (via wallet-rpc-daemon's
      // `node_get_tokens_info`), so icons & MLS-01 metadata load even when
      // the optional local indexer is turned OFF or still catching up.
      try {
        const infos = await rpc<(WalletRpcTokenInfo | null)[]>('node_get_tokens_info', {
          token_ids: [tokenId],
        });
        const info = infos?.[0];
        const rawUri =
          info?.type === 'FungibleToken'
            ? info.content.metadata_uri?.text?.trim()
            : info?.type === 'NonFungibleToken'
              ? (info.content.metadata.icon_uri?.text ?? info.content.metadata.media_uri?.text)?.trim()
              : undefined;
        if (!rawUri || (!rawUri.startsWith('ipfs://') && !rawUri.startsWith('https://'))) {
          return null;
        }
        const docRes = await fetch(toGatewayUrl(rawUri), {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!docRes.ok) return null;
        const rawDoc = (await docRes.json()) as unknown;
        return sanitizeTokenMetadata(rawDoc);
      } catch {
        return null;
      }
    }

    void Promise.all(
      missing.map(async (a) => [a.ticker, await resolveOne(a.mlTokenId!)] as const),
    ).then((entries) => {
      if (cancelled) return;
      setMetaMap((prev) => {
        const next: Record<string, TokenMetadata | null> = Object.create(null);
        Object.assign(next, prev);
        for (const [ticker, meta] of entries) next[ticker] = meta;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assets]);

  useEffect(() => {
    let cancelled = false;
    const wanted = assets
      .map((a) => ({ ticker: a.ticker, id: tickerToPriceId(a.ticker) }))
      .filter((e): e is { ticker: string; id: string } => e.id !== null);
    if (wanted.length === 0) return;
    void fetchUsdPrices(wanted.map((e) => e.id)).then((prices) => {
      if (cancelled) return;
      const next: Record<string, number | null> = Object.create(null);
      for (const { ticker, id } of wanted) {
        next[ticker] = typeof prices[id] === 'number' ? prices[id] : null;
      }
      setUsdPrices(next);
    });
    return () => {
      cancelled = true;
    };
  }, [assets]);

  // Connected-wallet balances for every asset (ETH side) - drives the
  // holdings-first token ordering and the per-row balance display.
  useEffect(() => {
    if (!ethAccount) {
      setEthBalances(Object.create(null));
      setEthBalanceBase(Object.create(null));
      return;
    }
    let cancelled = false;
    void Promise.all(
      assets.map(async (a) => {
        if (!a.ethAddress) return [a.ticker, null, null] as const;
        const base = await getTokenBalanceBase(a.ethAddress, ethAccount).catch(() => null);
        const formatted = base ? formatUnits(base.raw, base.decimals) : null;
        return [a.ticker, formatted, base] as const;
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, string | null> = Object.create(null);
      const nextBase: Record<string, { raw: bigint; decimals: number } | null> =
        Object.create(null);
      for (const [ticker, balance, base] of entries) {
        next[ticker] = balance;
        nextBase[ticker] = base;
      }
      setEthBalances(next);
      setEthBalanceBase(nextBase);
    });
    return () => {
      cancelled = true;
    };
  }, [ethAccount, assets]);

  const usdPrice = usdPrices[assetTicker] ?? null;
  const ethBalance = ethBalances[assetTicker] ?? null;

  const pickerAssets: PickerAsset[] = useMemo(
    () =>
      assets.map((a) => ({
        ticker: a.ticker,
        name:
          a.ticker === 'ml' ? 'Mintlayer' : (metaMap[a.ticker]?.name ?? a.ticker),
        tags: metaMap[a.ticker]?.tags ?? [],
      })),
    [assets, metaMap],
  );

  async function connectWallet() {
    setConnecting(true);
    setError(null);
    setInfo(null);
    try {
      await switchChainIfNeeded();
      const address = await connectMetaMask();
      setEthAccount(address);
      // The per-asset balance map effect below refetches on ethAccount change.
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setConnecting(false);
    }
  }

  async function switchChainIfNeeded() {
    const chain = chainForFlavor(flavor);
    if (!chain) return;
    await switchChain(chain.id, chain.params);
  }

  // 25% / 50% / Max of the wallet balance, capped by the per-request max.
  const applyFraction = useCallback(
    (fraction: number) => {
      const base = ethBalanceBase[assetTicker];
      if (!base || base.raw <= 0n) return;
      // Integer math on base units throughout: floats lose integer precision
      // past 2^53 (at 18 decimals that is ~0.009 tokens), so the old
      // truncation could land ABOVE the true balance and make the deposit
      // revert in transferFrom. 25%/50%/Max map to exact bigint factors.
      const pct = BigInt(Math.round(fraction * 100));
      let target = (base.raw * pct) / 100n;
      const max = asset?.maxAmountPerRequest;
      if (max !== undefined && /^\d+(\.\d+)?$/.test(max)) {
        try {
          const maxBase = parseUnits(max, base.decimals);
          if (target > maxBase) target = maxBase;
        } catch {
          /* malformed cap value - leave the uncapped target */
        }
      }
      // Trim formatUnits' cosmetic padding ("100.0" -> "100") but ONLY
      // when a decimal point exists: for 0-decimals tokens formatUnits
      // emits no fraction at all (1000n -> "1000") and a bare trailing-zero
      // strip would corrupt the amount 10^n-fold ("1000" -> "1").
      const s = formatUnits(target, base.decimals);
      setAmount(s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);
    },
    [ethBalanceBase, assetTicker, asset?.maxAmountPerRequest],
  );

  /** Persist a freshly broadcast bridge so the card survives refreshes. */
  function trackRequest(uuid: string, txHash: string) {
    saveInFlight({
      uuid,
      txHash,
      asset: assetTicker,
      amount: amount.trim(),
      receiver: receiver.trim(),
      destinationChain: direction === 'e2m' ? 'ML' : 'ETH',
      startedAt: new Date().toISOString(),
      lastStep: 1,
    });
    appendHistory({
      uuid,
      direction,
      asset: assetTicker,
      amount: amount.trim(),
      receiver: receiver.trim(),
      startedAt: new Date().toISOString(),
    });
    setHistoryToken((t) => t + 1);
    // Reset the previous bridge's tracking state: a terminal progress card
    // and a tripped poll backoff would both early-return the poll and WS
    // effects, so the new bridge would render the old bridge's completed
    // steps and never get refreshed.
    setTrackedProgress(null);
    setTrackedRequest(null);
    setPollUnavailable(false);
    pollFailuresRef.current = 0;
    setPhase('polling');
  }

  // ── Tracked-bridge monitor ──────────────────────────────────────────────
  // The 10s poll on GET /bridge-request/:uuid is the source of truth; the
  // /subscribe WebSocket only accelerates it (min 1.5s between prompted
  // polls). Polling stops on any terminal state.
  const pollTracked = useCallback(async () => {
    const current = loadInFlight();
    if (!current) return;
    try {
      const detail: BridgeRequestDetail = await sdk.getBridgeRequest(current.uuid);
      pollFailuresRef.current = 0;
      const next = deriveProgress(detail);
      // Fresh re-read doubles as both the takeover guard (a newer bridge's
      // progress must not be published under the old request) and the save
      // base (keeps lastStep monotonic against overlapping polls).
      const latest = loadInFlight();
      if (latest?.uuid !== current.uuid) return;
      setTrackedRequest(detail);
      setTrackedProgress(next);
      if (next.kind !== 'in-progress') {
        // Never let a stale request's terminal state stomp an active
        // submission of a NEW bridge: while the wallet prompt is up the
        // phase belongs to the new flow (and `busy` must not drop).
        // submitPhaseRef mirrors the `phase` state: this callback's deps
        // are empty by design (stable identity for the poll interval),
        // so a plain `phase` read would always see the initial value and
        // the guard would be dead code.
        if (!submittingRef.current && !SUBMIT_PHASES.has(submitPhaseRef.current)) {
          setPhase(
            next.kind === 'completed' ? 'done' : next.kind === 'manual' ? 'manual' : 'failed',
          );
        }
        // Flip the collapsed history row's chip too: the section only
        // re-reads on a token bump, and the card saying 'Completed' above
        // a row still reading 'In progress' reads as a contradiction.
        setHistoryToken((t) => t + 1);
      }
      const advanced = next.step > latest.lastStep;
      // First sight of the deposit hash (ML→ETH submits without one) -
      // persisted so the card links it even across refreshes.
      const depositHashArrived = !latest.depositTxHash && next.depositTxHash;
      if (advanced || depositHashArrived) {
        saveInFlight({
          ...latest,
          lastStep: Math.max(latest.lastStep, next.step),
          depositTxHash: latest.depositTxHash ?? next.depositTxHash ?? undefined,
        });
      }
      updateHistoryStatus(current.uuid, next.rawStatus);
    } catch {
      // A request the server no longer knows (pruned, or the network is
      // gone) must not be polled forever: after several consecutive
      // failures stop the interval/WS and say so on the card. The history
      // section can still retry from scratch.
      pollFailuresRef.current += 1;
      if (pollFailuresRef.current >= POLL_FAILURE_LIMIT) {
        setPollUnavailable(true);
        // Release the form: with the phase stuck at 'polling' the submit
        // button stayed disabled forever, and when no poll ever succeeded
        // the notice lives on the progress card, which never renders
        // (trackedProgress stays null). Same guard as the terminal branch:
        // never stomp a new submission's phase.
        if (!submittingRef.current && !SUBMIT_PHASES.has(submitPhaseRef.current)) {
          setPhase('idle');
        }
      }
    }
  }, []);

  useEffect(() => {
    const onFlight = () => setTracked(loadInFlight());
    window.addEventListener(IN_FLIGHT_EVENT, onFlight);
    return () => window.removeEventListener(IN_FLIGHT_EVENT, onFlight);
  }, []);

  useEffect(() => {
    if (!tracked) return;
    if (trackedProgress && trackedProgress.kind !== 'in-progress') return;
    if (pollUnavailable) return;
    void pollTracked();
    const id = setInterval(() => void pollTracked(), PROGRESS_POLL_MS);
    return () => clearInterval(id);
  }, [tracked, trackedProgress?.kind, pollUnavailable, pollTracked]);

  useEffect(() => {
    const uuid = tracked?.uuid;
    if (!uuid) return;
    if (trackedProgress && trackedProgress.kind !== 'in-progress') return;
    if (pollUnavailable) return;
    let socket: WebSocket | null = null;
    let closed = false;
    try {
      socket = new WebSocket(getSubscribeUrl());
      socket.onmessage = (event) => {
        if (closed) return;
        const payload =
          typeof event.data === 'string' ? event.data : String(event.data ?? '');
        if (
          payload.includes(uuid) &&
          Date.now() - wsThrottleRef.current > 1_500
        ) {
          wsThrottleRef.current = Date.now();
          void pollTracked();
        }
      };
      socket.onerror = () => {
        /* polling remains the source of truth */
      };
    } catch {
      /* no WebSocket support - polling only */
    }
    return () => {
      closed = true;
      socket?.close();
    };
  }, [tracked?.uuid, trackedProgress?.kind, pollUnavailable, pollTracked]);

  function dismissTracked() {
    clearInFlight();
    setTracked(null);
    setTrackedProgress(null);
    setTrackedRequest(null);
    setPollUnavailable(false);
    pollFailuresRef.current = 0;
    setPhase('idle');
  }

  function resetForm() {
    setPhase('idle');
    setAmount('');
    setReceiver('');
    setReceiverSuggestion(null);
    setBridgeTotp('');
  }

  function closeReview() {
    setReview(null);
    setBridgeTotp('');
  }

  async function submit(confirmed = false) {
    if (readOnly || !mlAccount || account == null || !submission.ready || submission.pending || busy || submittingRef.current || !indexerReady || addressLoading) return;
    if (confirmed) closeReview();
    if (!matchesPage()) {
      setError('Wallet changed. Refresh and verify your wallet before continuing.');
      return;
    }
    setError(null);
    setInfo(null);
    setReceiverSuggestion(null);
    if (!asset) {
      setError('No bridged asset selected.');
      return;
    }
    if (direction === 'm2e' && !asset.mlTokenId) {
      setError('This wallet cannot bridge native ML to Ethereum.');
      return;
    }
    if (!amount.trim() || !receiver.trim()) {
      setError(direction === 'e2m' ? 'Amount and Mintlayer address are required.' : 'Amount and Ethereum address are required.');
      return;
    }
    if (!isPositiveDecimal(amount)) {
      setError('Amount must be a positive decimal number.');
      return;
    }
    if (
      asset.maxAmountPerRequest &&
      /^\d+(\.\d+)?$/.test(asset.maxAmountPerRequest) &&
      parseFloat(amount.trim()) > parseFloat(asset.maxAmountPerRequest)
    ) {
      setError(`Maximum ${asset.maxAmountPerRequest} ${assetTicker} per bridge request.`);
      return;
    }
    if (direction === 'm2e') {
      const evmCheck = validateEvmAddress(receiver);
      if (!evmCheck.valid) {
        setError(evmCheck.error ?? 'Receiver must be a valid 0x… Ethereum address.');
        return;
      }
    }
    if (confirmed && direction === 'm2e' && !/^\d{6}$/.test(bridgeTotp.trim())) {
      setError('Enter your 6-digit 2FA code to sign the bridge transaction.');
      return;
    }

    // E2M: the ML receiver can be typo-corrected via the bech32 checksum.
    if (direction === 'e2m') {
      const hrp = hrpForNetwork('ml', networkType);
      if (!hrp) {
        // Fail closed: an unvalidatable address must never reach the bridge.
        setError(`Cannot validate Mintlayer addresses for network "${networkType}".`);
        return;
      }
      {
        const res = suggestAddressCorrection(receiver.trim(), hrp, 'ml');
        if (res.status === 'corrected' && res.corrected) {
          setReceiverSuggestion({ corrected: res.corrected, fixedChars: res.fixedChars ?? 1 });
          setError('Address checksum failed - review the suggested correction.');
          return;
        }
        if (res.status === 'invalid') {
          setError('Invalid Mintlayer address.');
          return;
        }
        // The deposit broadcasts on-chain before the bridge backend ever
        // sees the receiver, so the payload itself must be valid too (a
        // checksum-valid short-payload address would strand the funds).
        if (
          !validateMintlayerAddress(
            receiver.trim(),
            networkType === 'mainnet' ? 'mainnet' : 'testnet',
          ).valid
        ) {
          setError('Invalid Mintlayer address.');
          return;
        }
      }
    }

    // Review step: bridge transfers are irreversible - one explicit
    // confirmation with the full amount/fee/destination summary.
    // Starting a new bridge while one is already in flight takes over the
    // single tracked-bridge slot - ask before replacing it.
    const existingFlight = loadInFlight();
    const replacesTracking = !!existingFlight && (!trackedProgress || trackedProgress.kind === 'in-progress');
    const bridgeContract =
      config?.eth_flavor_specific_config?.[flavor]?.bridge_contract_address ??
      '';
    const feeSummary = directionFees
      ? (() => {
          const total = totalFee(directionFees.fixed_fee, amount.trim(), directionFees.percentage_fee ?? '');
          return total !== null ? `\nFee: ${total} ${assetTicker}` : '';
        })()
      : '';
    const accountRole = direction === 'm2e' ? 'Mintlayer source' : 'Mintlayer account for address lookup';
    const summary = `${amount.trim()} ${assetTicker} from ${sourceChain} to ${destinationChain}\n${accountRole}: ${accountTitle(mlAccount)}\nReceiver: ${receiver.trim()}${feeSummary}${direction === 'e2m' ? `\nBridge contract: ${bridgeContract}` : ''}`;
    const key = JSON.stringify([scopeKey, account, summary, direction, networkType, asset.ethAddress, asset.mlTokenId, ethAccount, replacesTracking && existingFlight]);
    if (!confirmed) {
      setBridgeTotp('');
      setReview({ key, summary, replacesTracking });
      return;
    }
    if (review?.key !== key) {
      setError('The transfer details changed. Review them again before sending.');
      return;
    }

    if (submittingRef.current) return;
    submittingRef.current = true;
    const details = { direction, asset: asset.ticker, amount: amount.trim(), receiver: receiver.trim() };
    try {
      if (direction === 'e2m') {
        // ── Ethereum → Mintlayer ──
        if (!ethAccount) throw new Error('Connect MetaMask first.');
        if (!asset.ethAddress) throw new Error('No Ethereum token configured for this asset.');
        await switchChainIfNeeded();
        if (!bridgeContract) {
          throw new Error('Bridge contract address is not configured.');
        }
        let reservation = '';
        const txHash = await depositToBridge(
          bridgeContract,
          asset.ethAddress,
          amount.trim(),
          receiver.trim(),
          setPhase,
          // switchChainIfNeeded already verified this resolves before we
          // got here; default to mainnet for the type-level null only.
          Number.parseInt(chainForFlavor(flavor)?.id ?? '0x1', 16),
          async () => { reservation = await submission.reserve(details); },
        );
        setPhase('submitting');
        await submission.recordHash(reservation, txHash);
        try {
          const res = await sdk.broadcastBridgeRequest({
            source_chain: sourceChain,
            destination_chain: destinationChain,
            asset: asset.ticker,
            amount: amount.trim(),
            receiver_address: receiver.trim(),
            deposit_transactions: [{ transaction_hash: txHash }],
          });
          if (!res.bridge_request_uuid) throw new Error('No bridge request ID received. Do not send another deposit.');
          trackRequest(res.bridge_request_uuid, txHash);
          await submission.acknowledge(reservation, res.bridge_request_uuid);
        } catch (broadcastErr) {
          // The deposit is already on Ethereum at this point - swallowing
          // the failure would orphan real funds. Record a provisional
          // history entry so the deposit stays visible, then surface the
          // broadcast error with the tx hash for support/contact.
          appendHistory({
            // A missing acknowledgement cannot tell us whether the bridge
            // received the deposit. Keep the on-chain hash for reconciliation.
            uuid: `orphan-${txHash}`,
            direction,
            asset: assetTicker,
            amount: amount.trim(),
            receiver: receiver.trim(),
            startedAt: new Date().toISOString(),
            status: 'Deposit broadcast; bridge acknowledgement unavailable',
          });
          setHistoryToken((t) => t + 1);
          throw broadcastErr;
        }
      } else {
        // ── Mintlayer → Ethereum ──
        // Note: `receiver` was already validated via `validateEvmAddress` above;
        // Mintlayer → Ethereum signs strictly with the local Mintlayer wallet and
        // does not require MetaMask to be connected.
        setPhase('signing');
        const signedRes = await fetch('/api/bridge/ml-intent-tx', {
          method: 'POST',
          headers: { ...walletHeaders(account), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            account,
            token_id: asset.mlTokenId,
            ticker: asset.ticker,
            destination: config?.eth_flavor_specific_config?.[flavor]?.m2e?.deposit_tx_destination,
            amount: amount.trim(),
            intent: receiver.trim(),
            totp_code: bridgeTotp.trim(),
          }),
        });
        // Session expiry: the auth middleware answers with a 302 to /login,
        // which fetch silently follows - the body is HTML, not JSON.
        if (signedRes.redirected) {
          setBridgeTotp('');
          setPhase('idle');
          setError('Your session expired - redirecting to login…');
          setTimeout(() => location.assign('/login'), 800);
          return;
        }
        if (!(signedRes.headers.get('content-type') ?? '').includes('application/json')) {
          // Proxy interstitial / gateway error page - parse nothing.
          throw new Error(`Bridge signing failed (HTTP ${signedRes.status}) - no transaction was created.`);
        }
        const signed = await signedRes.json() as { ok: boolean; error?: string; raw_transaction?: string; intent?: string; code_consumed?: boolean };
        if (!signed.ok || !signed.raw_transaction || !signed.intent) {
          // Failures after the step-up gate consumed the authenticator code:
          // clear the field so the retry starts with a fresh code.
          const consumedHint = signed.code_consumed
            ? ' Your authenticator code was consumed - enter a fresh code to retry.'
            : '';
          if (signed.code_consumed) {
            setBridgeTotp('');
          }
          throw new Error((signed.error ?? 'Failed to create the bridge transaction.') + consumedHint);
        }
        setPhase('submitting');
        setBridgeTotp('');
        const reservation = await submission.reserve(details);
        try {
          const res = await sdk.broadcastBridgeRequest({
            source_chain: sourceChain,
            destination_chain: destinationChain,
            asset: asset.ticker,
            amount: amount.trim(),
            receiver_address: receiver.trim(),
            deposit_transactions: [
              { raw_transaction: signed.raw_transaction, intent: signed.intent },
            ],
          });
          if (!res.bridge_request_uuid) throw new Error('No bridge request ID received. Do not send another deposit.');
          trackRequest(res.bridge_request_uuid, '');
          await submission.acknowledge(reservation, res.bridge_request_uuid);
        } catch (broadcastErr) {
          // The signed transaction was handed to the bridge backend, which
          // broadcasts it itself: a dropped response here can mean the
          // deposit ALREADY went through (the e2m analogue records its
          // orphan from the on-chain hash; nothing observable is left
          // client-side here). Record a provisional row so a retrying user
          // sees that attempt one may have landed, then say so in the error.
          appendHistory({
            uuid: `unknown-${Date.now()}`,
            direction,
            asset: assetTicker,
            amount: amount.trim(),
            receiver: receiver.trim(),
            startedAt: new Date().toISOString(),
            status: 'Submitted; result unknown - check before retrying',
          });
          setHistoryToken((t) => t + 1);
          const detail = broadcastErr instanceof Error ? broadcastErr.message : String(broadcastErr);
          throw new Error(
            `${detail} - after signing, the bridge did not answer: the deposit MAY have gone through. Check the history list below before retrying.`,
          );
        }
      }
    } catch (err) {
      // Wallet rejections are user choices, not failures - an EvmError with
      // code 4001 renders as neutral info, everything else as a real error.
      const e = normalizeEvmRejection(err);
      if (e.code === 4001) {
        setInfo(e.message);
        setPhase('idle');
      } else {
        // Note: an e2m failure AFTER the deposit broadcast also leaves a
        // provisional history entry (see the e2m branch) - the money is
        // not lost, it is sitting in the deposit waiting for a retry.
        setError(e.message);
        setPhase('idle');
      }
    } finally {
      submittingRef.current = false;
    }
  }

  const busy = phase === 'approve' || phase === 'deposit' || phase === 'signing' || phase === 'submitting' || phase === 'polling';
  const receiverLabel = direction === 'e2m' ? 'Your Mintlayer address (receiver)' : 'Your Ethereum address (receiver)';

  const bridgePath = account == null ? '/bridge' : accountPath('/bridge', account);
  async function openBridgeInSystemBrowser() {
    setOpeningSystemBrowser(true);
    setError(null);
    try {
      const res = await fetch('/api/desktop/open-browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: bridgePath }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
      if (!res.ok || data.ok === false) {
        throw new Error(data.error ?? 'Could not open system browser automatically — copy the URL below.');
      }
      setInfo(
        `Opened ${data.url ?? 'the local Bridge'} in your default browser. Sign in there to connect MetaMask against your local Mintlayer node.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setOpeningSystemBrowser(false);
    }
  }

  // ── Gating cards ──────────────────────────────────────────────────────────────
  // Gate deposits, not the global hold, tracking or shared browser history.
  let depositNotice = null;
  if (endpointsDiffer) {
    depositNotice = <p role="alert">Bridge deposits are disabled: the signing and broadcast endpoints do not match. You can still track previous transfers.</p>;
  } else if (!context) {
    depositNotice = <p role="alert">Bridge deposits are disabled. Open and verify your Mintlayer wallet and account, then refresh. You can still track previous transfers.</p>;
  } else if (indexerEnabled && indexerError) {
    depositNotice = (
      <div className={card}>
        <div className="flex items-center gap-3 mb-3">
          <h2 className="text-base font-semibold text-gray-100">Indexer status unavailable</h2>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          The bridge stays disabled while the indexer status is unknown, so you don&apos;t act on
          incomplete balances or history.
        </p>
        <button onClick={loadIndexerStatus} className={primaryBtn + ' w-auto px-4'}>Retry</button>
      </div>
    );
  } else if (indexerEnabled && indexerStatus && !indexerStatus.nodeUp) {
    depositNotice = (
      <div className={card}>
        <div className="flex items-center gap-3 mb-3">
          <h2 className="text-base font-semibold text-gray-100">The Mintlayer node is unreachable</h2>
        </div>
        {isDesktop ? (
          <p className="text-sm text-gray-400 mb-4">
            The bridge needs your local node to verify balances and history. Check that the desktop node daemon has finished starting.
          </p>
        ) : (
          <>
            <p className="text-sm text-gray-400 mb-3">
              The bridge needs the node to verify balances and history. Check that the node daemon is
              running:
            </p>
            <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400 mb-4">
              docker compose ps node-daemon
            </code>
          </>
        )}
        <button onClick={loadIndexerStatus} className={primaryBtn + ' w-auto px-4'}>Retry</button>
      </div>
    );
  } else if (indexerEnabled && indexerStatus && !indexerStatus.up) {
    // Distinguish "indexer down" from "still syncing" - both leave synced
    // false, but a down indexer would otherwise render as syncing block #0
    // (0%) forever with no hint that anything is actually wrong.
    depositNotice = (
      <div className={card}>
        <div className="flex items-center gap-3 mb-3">
          <h2 className="text-base font-semibold text-gray-100">The indexer is offline</h2>
        </div>
        {isDesktop ? (
          <p className="text-sm text-gray-400 mb-4">
            The bridge needs the local indexer to read balances and history. Turn on the{' '}
            <a href="/management/settings#optional-services" className="text-mint-400 hover:text-mint-300 underline">
              Local Indexer in Settings
            </a>.
          </p>
        ) : (
          <>
            <p className="text-sm text-gray-400 mb-3">
              The bridge needs the indexer to read balances and history. Start it with:
            </p>
            <code className="block rounded bg-gray-800 px-3 py-2 text-xs font-mono text-mint-400 mb-4">
              docker compose --profile indexer up -d
            </code>
          </>
        )}
        <button onClick={loadIndexerStatus} className={primaryBtn + ' w-auto px-4'}>Retry</button>
      </div>
    );
  } else if (indexerEnabled && indexerStatus && !indexerStatus.synced) {
    const { height, nodeHeight } = indexerStatus;
    depositNotice = (
      <div className={card}>
        <SyncRow service={{ label: 'Indexer', state: 'Syncing', height: height ?? undefined, target: nodeHeight ?? undefined }} />
        <p className="text-sm text-gray-400">Transfers become available when the indexer catches up.</p>
      </div>
    );
  }

  const readOnly = !!depositNotice || !mlAccount;
  const phaseState =
    phase === 'done' ? 'ok' : phase === 'failed' || phase === 'manual' ? 'bad' : 'busy';
  const phaseLabel =
    phase === 'approve'
      ? 'Waiting for ERC20 approval in MetaMask…'
      : phase === 'deposit'
        ? 'Waiting for deposit confirmation in MetaMask…'
        : phase === 'signing'
          ? 'Signing the bridge transaction with your ML wallet…'
          : phase === 'submitting'
            ? 'Submitting the bridge request…'
            : phase === 'polling'
              ? 'Agents are processing…'
              : phase === 'done'
                ? 'Bridge completed - tokens arrived.'
                : phase === 'failed'
                  ? 'Bridge failed.'
                  : phase === 'manual'
                    ? 'Escalated for manual review - support will look at this request.'
                    : '';

  return (
    <div className="space-y-6">
      {submission.warning && <p role="alert" className="break-all text-amber-300">{submission.warning}</p>}
      {submission.pending && !submittingRef.current && (
        <section role="alert" className="space-y-2 break-words rounded-lg border border-amber-700 p-4 text-amber-200">
          <h2 className="font-semibold">Verify the previous deposit before sending again</h2>
          <p>{submission.pending.amount} {submission.pending.asset} from {submission.pending.direction === 'e2m' ? 'Ethereum to Mintlayer' : 'Mintlayer to Ethereum'} on {new Date(submission.pending.startedAt).toLocaleString()}</p>
          <p className="break-all">Receiver: {submission.pending.receiver}</p>
          {submission.pending.hash && <p className="break-all">Ethereum transaction: {submission.pending.hash}</p>}
          <p>This hold applies to all wallets and accounts. The outcome is unconfirmed. Check the source wallet and contact bridge support if unsure. Clearing this notice does not cancel or reverse a deposit.</p>
          <button type="button" aria-haspopup="dialog" className="underline min-h-11" onClick={() => setReviewHold(true)}>Review deposit hold</button>
          {reviewHold && <ActionModal title="Review deposit hold" onClose={() => setReviewHold(false)}>
          <p className="break-all">{submission.pending.amount} {submission.pending.asset} to {submission.pending.receiver}</p>
          <p>Check your source wallet first. Clearing the hold does not reverse the transfer.</p>
          <form onSubmit={event => {
            event.preventDefault();
            const form = event.currentTarget;
            const code = String(new FormData(form).get('code') ?? '');
            form.reset();
            setReviewHold(false);
            void submission.resolve(code);
          }} className="space-y-2">
            <label className="block"><input type="checkbox" required /> I have independently verified the outcome.</label>
            <input name="code" aria-label="Deposit review 2FA code" className={totpInput} inputMode="numeric" required pattern="[0-9]{6}" placeholder="2FA code" />
            <p>You can clear the hold five minutes after submission.</p>
            <button type="submit" className={primaryBtn}>Clear deposit hold</button>
          </form>
          </ActionModal>}
        </section>
      )}
      {configError && (
        <div role="alert" className="rounded-lg border border-amber-800 bg-amber-950/30 px-4 py-3 text-sm text-amber-200">
          The bridge service is unavailable. Transfers are paused.
          <details className="mt-2 text-xs"><summary>Connection details</summary><p className="mt-2 break-all">{configError}</p></details>
        </div>
      )}

      {depositNotice}
      {!depositNotice && context && (context.scope === 'all' ? (
        <label className="block text-sm text-gray-300">
          Mintlayer account
          <select className={input + ' mt-1'} value={choice} disabled={busy || submittingRef.current}
            onChange={event => setChoice(event.currentTarget.value)}>
            <option value="" disabled>Choose an account</option>
            {context.accounts.map(item => <option key={item.index} value={item.index}>{accountTitle(item)}</option>)}
          </select>
        </label>
      ) : mlAccount && context.accounts.length > 1 && (
        <p className="text-sm text-gray-300 break-all">Mintlayer account: {accountTitle(mlAccount)}</p>
      ))}
      {!readOnly && <>
      {/* ── Direction toggle ── */}
      <div
        role="radiogroup"
        aria-label="Bridge direction"
        className="grid grid-cols-2 gap-3"
        onKeyDown={(e) => {
          if (addressLoading || busy) return;
          if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault();
            const next: Direction = direction === 'e2m' ? 'm2e' : 'e2m';
            setDirection(next);
            setError(null);
            setInfo(null);
            setReceiverSuggestion(null);
          }
        }}
      >
        {(
          [
            { key: 'e2m', label: 'Ethereum to Mintlayer' },
            { key: 'm2e', label: 'Mintlayer to Ethereum' },
          ] as const
        ).map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="radio"
            disabled={addressLoading || busy}
            aria-checked={direction === key}
            tabIndex={direction === key ? 0 : -1}
            onClick={() => { setDirection(key); setError(null); setInfo(null); setReceiverSuggestion(null); }}
            className={`rounded-xl border px-4 py-3 text-left transition-colors ${
              direction === key
                ? 'border-mint-600 bg-mint-900/20'
                : 'border-gray-800 bg-gray-900 hover:border-gray-700'
            }`}
          >
            <p className={`text-sm font-semibold ${direction === key ? 'text-mint-300' : 'text-gray-300'}`}>{label}</p>
          </button>
        ))}
      </div>

      {/* ── Ethereum side (hidden inside the Desktop WebView where browser extensions cannot be installed) ── */}
      {!hideEthWalletBlock && (
        <div className={card}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-semibold text-gray-100">Ethereum wallet</h2>
            {ethAccount ? (
              <span className="text-xs text-gray-500 font-mono">
                {ethAccount.slice(0, 6)}…{ethAccount.slice(-4)}
                {ethBalance !== null && ` · ${ethBalance} ${assetTicker}`}
              </span>
            ) : null}
          </div>
          {ethAccount ? (
            <p className="text-sm text-mint-300">MetaMask connected.</p>
          ) : metamaskInstalled ? (
            <button onClick={connectWallet} disabled={connecting} className={primaryBtn}>
              {connecting ? 'Connecting…' : 'Connect MetaMask'}
            </button>
          ) : (
            <p className="text-sm text-gray-400">
              MetaMask not detected.{' '}
              <a
                href="https://metamask.io/download/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-mint-400 underline hover:text-mint-300"
              >
                Install MetaMask
              </a>{' '}
              to bridge ERC20 tokens.
            </p>
          )}
        </div>
      )}

      </>}
      {/* ── Bridge form ── */}
      <div className={card + ' space-y-4'} hidden={readOnly && !tracked}>
        {!readOnly && <>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label id="bridge-asset-label" className="block text-xs text-gray-400 mb-1">Asset</label>
            <BridgeTokenPicker
              assets={pickerAssets}
              value={assetTicker}
              onChange={(t) => setAssetTicker(t)}
              metadata={metaMap}
              balances={ethBalances}
              usdPrices={usdPrices}
            />
          </div>
          <div>
            <label htmlFor="bridge-amount" className="block text-xs text-gray-400 mb-1">Amount</label>
            <input
              id="bridge-amount"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              inputMode="decimal"
              autoComplete="off"
              className={input}
            />
            {direction === 'e2m' && ethBalance !== null && (
              <div className="mt-1 flex gap-2">
                {([['25%', 0.25], ['50%', 0.5], ['Max', 1]] as const).map(([label, f]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => applyFraction(f)}
                    className="rounded border border-gray-700 px-2 py-0.5 text-xs text-gray-300 hover:border-mint-600 hover:text-mint-300"
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {usdPrice !== null && /^\d+(\.\d+)?$/.test(amount.trim()) && parseFloat(amount.trim()) > 0 && (
              <p className="text-xs text-gray-500 mt-1">
                ≈ ${(parseFloat(amount.trim()) * usdPrice).toLocaleString(undefined, { maximumFractionDigits: 2 })} USD
              </p>
            )}
            {asset?.maxAmountPerRequest && (
              <p className="text-xs text-gray-500 mt-1">
                Max {asset.maxAmountPerRequest} {assetTicker} per request
              </p>
            )}
            {directionFees && (
              <p className="text-xs text-gray-500 mt-1">
                {(() => {
                  const pct = directionFees.percentage_fee ?? '';
                  const amountValid = /^\d+(\.\d+)?$/.test(amount.trim());
                  const total = amountValid
                    ? totalFee(directionFees.fixed_fee, amount.trim(), pct)
                    : null;
                  const parts = [
                    `fixed ${directionFees.fixed_fee} ${assetTicker}`,
                    pct ? ` + ${pct}${pct.endsWith('%') ? '' : '%'} of amount` : '',
                  ];
                  return total !== null
                    ? `Total fee ${total} ${assetTicker} (${parts.join('')})`
                    : `Fee: fixed ${directionFees.fixed_fee} ${assetTicker}${pct ? ` + ${pct}` : ''}`;
                })()}
              </p>
            )}
          </div>
        </div>

        {asset && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-gray-800 bg-gray-900/60 px-3 py-2 text-xs text-gray-400">
            {metaMap[assetTicker]?.description && (
              <p className="w-full line-clamp-2 text-gray-400">{metaMap[assetTicker]?.description}</p>
            )}
            <span className="font-medium text-gray-300">
              {metaMap[assetTicker]?.name && metaMap[assetTicker]?.name !== assetTicker
                ? `${metaMap[assetTicker]?.name} (${assetTicker})`
                : assetTicker}
            </span>
            {usdPrice !== null && <span>· ${usdPrice.toLocaleString(undefined, { maximumFractionDigits: 6 })}</span>}
            {asset.maxAmountPerRequest && <span>· max {asset.maxAmountPerRequest} per request</span>}
          </div>
        )}

        <div>
          <label htmlFor="bridge-receiver" className="block text-xs text-gray-400 mb-1">{receiverLabel}</label>
          <div className="flex gap-2">
            <input
              id="bridge-receiver"
              disabled={addressLoading}
              value={receiver}
              onChange={e => { setReceiver(e.target.value); setReceiverSuggestion(null); }}
              placeholder={direction === 'e2m' ? (networkType === 'mainnet' ? 'mtc1…' : 'tmt1…') : '0x…'}
              className={input}
              autoComplete="off"
              spellCheck={false}
            />
            {direction === 'e2m' ? (
              <button
                type="button"
                onClick={useMlAddress}
                disabled={addressLoading}
                title="Fill in a receive address from your Mintlayer wallet"
                className="shrink-0 rounded-lg border border-mint-700 bg-mint-900/30 hover:bg-mint-900/60 px-3 text-xs font-medium text-mint-300 transition-colors disabled:opacity-50"
              >
                {addressLoading ? '…' : 'Use my ML address'}
              </button>
            ) : !hideEthWalletBlock ? (
              <button
                type="button"
                onClick={() => { if (ethAccount) { setReceiver(ethAccount); setReceiverSuggestion(null); } }}
                disabled={!ethAccount}
                title="Fill in your connected MetaMask address"
                className="shrink-0 rounded-lg border border-mint-700 bg-mint-900/30 hover:bg-mint-900/60 px-3 text-xs font-medium text-mint-300 transition-colors disabled:opacity-50"
              >
                Use MetaMask
              </button>
            ) : null}
          </div>
          {receiverSuggestion && (
            <div className="mt-2">
              <AddressSuggestion
                corrected={receiverSuggestion.corrected}
                fixedChars={receiverSuggestion.fixedChars}
                onAccept={() => { setReceiver(receiverSuggestion.corrected); setReceiverSuggestion(null); }}
                onDismiss={() => setReceiverSuggestion(null)}
              />
            </div>
          )}
        </div>

        {direction === 'm2e' && asset && !asset.mlTokenId && <p className="text-sm text-amber-300">Select a bridged token to send to Ethereum.</p>}
        {review && !submission.pending && (
          <ActionModal title="Review bridge transfer" onClose={closeReview}>
            <p className="whitespace-pre-line break-all">{review.summary}</p>
            <p className="text-amber-300">You cannot reverse this transfer.</p>
            <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(true); }}>
            {review.replacesTracking && <label className="block"><input type="checkbox" required /> Track this transfer instead. My previous transfer will continue in the background.</label>}
            {direction === 'm2e' && <div>
            <label htmlFor="bridge-totp" className="block text-sm text-gray-300 mb-1">Authenticator code</label>
            <input
              id="bridge-totp"
              required pattern="[0-9]{6}" maxLength={6}
              value={bridgeTotp}
              onChange={(e) => setBridgeTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              inputMode="numeric"
              autoComplete="one-time-code"
              className={totpInput}
            />
            </div>}
            <button className={primaryBtn} type="submit" disabled={busy || !indexerReady || addressLoading || (direction === 'm2e' && bridgeTotp.length !== 6)}>
              {direction === 'm2e' ? `Send ${assetTicker} to bridge` : `Deposit ${assetTicker} with MetaMask`}
            </button>
            </form>
          </ActionModal>
        )}

        {error && (
          <div role="alert" className="rounded-lg border border-red-800 bg-red-900/30 px-3 py-2 text-red-300 text-sm">{error}</div>
        )}
        {info && (
          <div role="status" className="rounded-lg border border-gray-700 bg-gray-800/60 px-3 py-2 text-gray-300 text-sm">{info}</div>
        )}
        </>}
        {tracked && trackedProgress && (
          <div
            role="status"
            className={`rounded-lg border px-3 py-3 text-sm ${
              trackedProgress.kind === 'completed'
                ? 'border-mint-700 bg-mint-900/20'
                : trackedProgress.kind === 'failed'
                  ? 'border-red-800 bg-red-950/50'
                  : trackedProgress.kind === 'manual'
                    ? 'border-amber-800 bg-amber-900/20'
                    : 'border-gray-700 bg-gray-800/60'
            }`}
          >
            <p className="font-semibold text-gray-100 mb-2">
              Tracked on this browser: {tracked.amount} {tracked.asset} to{' '}
              {tracked.destinationChain === 'ML' ? 'Mintlayer' : 'Ethereum'}
            </p>
            <ol className="space-y-1.5 mb-2">
              {PROGRESS_STEP_LABELS.map((label, idx) => {
                const stepNo = idx + 1;
                const reached = trackedProgress.step >= stepNo;
                const isTerminal = stepNo === 5;
                const terminalMismatch =
                  isTerminal && trackedProgress.kind !== 'completed';
                return (
                  <li key={label} className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        reached
                          ? terminalMismatch
                            ? trackedProgress.kind === 'manual'
                              ? 'bg-amber-400'
                              : 'bg-red-400'
                            : 'bg-mint-400'
                          : 'bg-gray-600'
                      }`}
                    />
                    <span className={reached ? 'text-gray-200' : 'text-gray-500'}>
                      {terminalMismatch
                        ? trackedProgress.kind === 'manual'
                          ? 'Manual review required. Check the request status before sending again.'
                          : 'Bridge request failed - contact support with the request ID'
                        : label}
                    </span>
                  </li>
                );
              })}
            </ol>
            {(tracked.txHash || tracked.depositTxHash || trackedProgress.mlTxHash) && (
              <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs mb-1">
                {(tracked.txHash || tracked.depositTxHash) &&
                  isEthTxHash(tracked.txHash || tracked.depositTxHash || '') && (
                    <a
                      href={`${ethExplorerBase(flavor)}/tx/${tracked.txHash || tracked.depositTxHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-mint-300 underline hover:opacity-80"
                    >
                      Deposit on Etherscan
                    </a>
                  )}
                {trackedProgress.mlTxHash && isTxHashLike(trackedProgress.mlTxHash) && (
                  <a
                    href={
                      isEthTxHash(trackedProgress.mlTxHash)
                        ? `${ethExplorerBase(flavor)}/tx/${trackedProgress.mlTxHash}`
                        : `${mlExplorerBase(networkType)}/transaction/${trackedProgress.mlTxHash}`
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-mint-300 underline hover:opacity-80"
                  >
                    {/* mlTxHash is the payout leg: Ethereum-side when the
                        destination is ETH, Mintlayer-side when it is ML -
                        route by hash shape, not the live form toggle. */}
                    {isEthTxHash(trackedProgress.mlTxHash)
                      ? 'Payout on Etherscan'
                      : 'Payout on the Mintlayer explorer'}
                  </a>
                )}
                {tracked.depositTxHash &&
                  !isEthTxHash(tracked.depositTxHash) &&
                  isTxHashLike(tracked.depositTxHash) && (
                    <a
                      href={`${mlExplorerBase(networkType)}/transaction/${tracked.depositTxHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-mint-300 underline hover:opacity-80"
                    >
                      Deposit on the Mintlayer explorer
                    </a>
                  )}
              </p>
            )}
            <p className="text-xs text-gray-500 font-mono break-all">
              request {tracked.uuid}
            </p>
            {pollUnavailable && (
              <p className="text-xs text-amber-400 mt-1">
                Live status unavailable - the bridge service did not answer recent checks. The
                bridge request itself keeps running; retry from the history list below.
              </p>
            )}
            {trackedProgress.kind !== 'in-progress' ? (
              <div className="flex gap-3 mt-2">
                <button
                  type="button"
                  onClick={() => {
                    dismissTracked();
                    resetForm();
                  }}
                  className="underline font-semibold hover:opacity-80 text-gray-200"
                >
                  {readOnly ? 'Dismiss' : 'Bridge another'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={dismissTracked}
                className="mt-2 text-xs text-gray-500 underline hover:opacity-80"
              >
                Stop tracking (the bridge keeps processing)
              </button>
            )}
          </div>
        )}

        {tracked && pollUnavailable && !trackedProgress && (
          <div role="alert" className="rounded-lg border border-amber-800 bg-amber-900/20 px-3 py-3 text-sm text-amber-200">
            <p className="mb-2">
              Live status unavailable - the bridge service did not answer recent checks. The
              bridge request itself keeps running; its outcome appears in the history list below
              once the service recovers.
            </p>
            <button
              type="button"
              onClick={dismissTracked}
              className="text-xs text-gray-400 underline hover:opacity-80"
            >
              Stop tracking (the bridge keeps processing)
            </button>
          </div>
        )}

        {(phase === 'approve' || phase === 'deposit' || phase === 'signing' || phase === 'submitting') && phaseLabel && (
          <div
            role="status"
            className="rounded-lg border border-gray-700 bg-gray-800/60 px-3 py-2 text-sm text-gray-300"
          >
            {phaseLabel}
          </div>
        )}

        {readOnly ? null : direction === 'e2m' && hideEthWalletBlock ? (
          <div className="rounded-lg border border-mint-800/70 bg-mint-950/30 p-4 space-y-3">
            <div>
              <p className="text-sm font-semibold text-gray-100">
                Sign Ethereum deposits in your browser
              </p>
              <p className="text-xs text-gray-400 mt-1">
                Desktop app windows cannot run browser extensions like MetaMask or Rabby. Open this local Bridge URL in your browser (Chrome, Brave, or Firefox) — it connects directly to your local Mintlayer Nexus node on <code className="font-mono text-gray-300">localhost</code>, where you can choose a receive address and sign the ERC-20 deposit with your browser wallet.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={openingSystemBrowser}
                onClick={() => void openBridgeInSystemBrowser()}
                className="rounded-lg bg-mint-700 hover:bg-mint-600 px-4 py-2 text-xs font-semibold text-white transition-colors disabled:opacity-50"
              >
                {openingSystemBrowser ? 'Opening browser…' : 'Open bridge in browser'}
              </button>
              {typeof window !== 'undefined' && (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-gray-700 bg-gray-900/80 px-2.5 py-1.5 text-xs font-mono text-gray-300">
                  {`${window.location.origin}${bridgePath}`}
                  <CopyButton value={`${window.location.origin}${bridgePath}`} title="Copy local Bridge URL" />
                </span>
              )}
            </div>
          </div>
        ) : direction === 'e2m' && !ethAccount ? (
          <button onClick={connectWallet} disabled={connecting || !metamaskInstalled} className={primaryBtn}>
            {connecting ? 'Connecting…' : 'Connect MetaMask'}
          </button>
        ) : (
          <button type="button" aria-haspopup="dialog" onClick={() => void submit()} disabled={busy || addressLoading || !submission.ready || !!submission.pending || !config || !indexerReady} className={primaryBtn}>
            {busy
              ? 'Working…'
              : !indexerReady
                ? 'Waiting for the indexer…'
                : `Review ${assetTicker || 'token'} transfer`}
          </button>
        )}
      </div>

      <BridgeHistorySection
        refreshToken={historyToken}
        networkType={networkType}
        flavor={flavor}
      />
    </div>
  );
}
