"use client";

import { useState, useEffect, useRef } from "react";
import { watchTx } from "@/lib/txWatcher";
import { submitWithToast } from "@/lib/toastStore";
import { CopyButton } from "@/components/CopyButton";
import type { OrderInfo, TokenCurrency } from "@/lib/wallet-rpc";
import { rpc } from '@/lib/client-rpc';
import { accountPath, type AccountContext, type WalletAccount } from '@/lib/accounts';
import { loadOwnOrders, tradingAccountLabel, type OwnedOrder } from './tradingOrders';
import { getTokensInfoByIds } from '@/lib/token-info-client';
import { stakeTrade } from '@/lib/stake-trade-client';
import { UNKNOWN_WRITE } from '@/lib/write-outcome';
import { TotpField } from '@/components/ui/TotpField';
import { createPortal } from 'react-dom';
import { ModalOverlay } from '@/components/ui/ModalOverlay';
import { AuthenticatedActionDialog } from '@/components/ui/AuthenticatedActionDialog';
import { submitStakeTrade } from '@/lib/staking-client';
import { aggregateLevels, fmtQty } from '@/components/orderBookDepth';
import { mulDecimal, divDecimal } from '@/lib/decimal';
import { isValidAmount } from '@/lib/validation';

// Raw shape returned by order_list_all_active (flat, no existing_order_data wrapper)
interface ActiveOrderRaw {
  order_id: string;
  initially_asked: TokenCurrency;
  initially_given: TokenCurrency;
  ask_balance: { atoms: string; decimal: string };
  give_balance: { atoms: string; decimal: string };
  is_own: boolean;
}

function normalizeActiveOrder(o: ActiveOrderRaw): OrderInfo {
  return {
    order_id: o.order_id,
    initially_asked: o.initially_asked,
    initially_given: o.initially_given,
    existing_order_data: {
      ask_balance: o.ask_balance,
      give_balance: o.give_balance,
      creation_timestamp: { timestamp: 0 },
      is_frozen: false,
    },
    is_marked_as_frozen_in_wallet: false,
    is_marked_as_concluded_in_wallet: false,
  };
}

// ── Favourites (shared with TokenSearch) ──────────────────────────────────────

interface FavouriteEntry {
  tokenId: string;
  ticker: string;
}

async function loadFavourites(): Promise<FavouriteEntry[]> {
  try {
    const res = await fetch("/api/prefs");
    const data = await res.json() as { ok: boolean; value?: FavouriteEntry[] };
    return data.ok ? (data.value ?? []) : [];
  } catch {
    return [];
  }
}

function saveFavourites(favs: FavouriteEntry[]): void {
  fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(favs),
  }).catch(() => {});
}

// ── Error translation ─────────────────────────────────────────────────────────

function friendlyError(err: unknown): string {
  const raw = (err as Error)?.message ?? String(err);
  if (raw.includes(UNKNOWN_WRITE)) return raw;
  const lower = raw.toLowerCase();

  if (lower.includes('not enough funds') || lower.includes('coin selection error')) {
    // Extract "got" atoms if present
    const gotMatch = raw.match(/got:\s*Amount\s*\{\s*atoms:\s*(\d+)\s*\}/i);
    const gotAtoms = gotMatch ? BigInt(gotMatch[1]) : null;
    const gotML = gotAtoms !== null
      // ML carries 11 decimals (1 ML = 10^11 atoms, consensus conventions).
      ? (Number(gotAtoms) / 1e11).toLocaleString(undefined, { maximumFractionDigits: 8 }) + ' ML'
      : null;
    return gotML
      ? `Insufficient funds - your balance (${gotML}) is too low to cover this transaction including fees.`
      : 'Insufficient funds to cover this transaction including fees.';
  }
  if (lower.includes('no wallet') || lower.includes('wallet not open')) {
    window.location.href = '/';
    return '';
  }
  if (lower.includes('cannot reach') || lower.includes('network') || lower.includes('fetch')) {
    return 'Could not reach the wallet daemon. Check that all services are running.';
  }
  if (lower.includes('broadcast') || lower.includes('rejected')) {
    return 'Transaction was rejected by the network. Please try again.';
  }
  if (lower.includes('already exists') || lower.includes('duplicate')) {
    return 'This transaction has already been submitted.';
  }
  if (lower.includes('locked') || lower.includes('private key')) {
    return 'Wallet is locked. Unlock your private keys first.';
  }
  if (lower.includes('no orders available')) {
    return 'No matching orders available to fill.';
  }
  // Strip noisy "Wallet controller error: Wallet error:" prefixes
  return raw
    .replace(/^wallet controller error:\s*/i, '')
    .replace(/^wallet error:\s*/i, '');
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function currencyLabel(c: TokenCurrency, tickerMap?: Map<string, string>): string {
  if (c.type === "Coin") return "ML";
  const id = c.content.id;
  return tickerMap?.get(id) ?? (id.slice(0, 10) + "…");
}

function currencyAmount(c: TokenCurrency): string {
  return c.content.amount.decimal;
}

function formatTimestamp(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString();
}

/** Price in ML per token unit */
function calcPrice(mlDecimal: string, tokenDecimal: string): string {
  // Exact BigInt division (no float rounding, no exponent notation, and no
  // thousands separators: a comma-grouped string pasted into the number
  // input below would parseFloat-truncate at the comma - "1,234.5" -> 1).
  return divDecimal(mlDecimal, tokenDecimal, 8) ?? "-";
}

// ── Buy / Sell panel ──────────────────────────────────────────────────────────

function BuySellPanel({
  account,
  selectedTokenId,
  ticker,
  pairAsks,
  pairBids,
  mlBalance,
  tokenBalance,
  pairDecimals,
  onCreated,
  onPairRefresh,
  onSubmitting,
  onClose,
  prefill,
}: {
  account: WalletAccount;
  selectedTokenId: string | null;
  ticker: string;
  pairAsks: OrderInfo[];
  pairBids: OrderInfo[];
  mlBalance: string | null;
  tokenBalance: string | null;
  /** Pair token's number_of_decimals (SSR-resolved) for pre-burn validation. */
  pairDecimals: number;
  onCreated: () => void;
  onPairRefresh: () => void;
  onSubmitting: (pending: boolean) => void;
  onClose: () => void;
  /** Order-book rows never execute here - a click prefills this form. */
  prefill: { side: "buy" | "sell"; price: string; amount: string } | null;
}) {
  const [side, setSide]     = useState<"buy" | "sell">("buy");
  const [type, setType]     = useState<"limit" | "market">("limit");
  const [tokenId, setTokenId] = useState(""); // manual token ID when no pair selected
  const [amount, setAmount] = useState("");   // token amount
  const [price, setPrice]   = useState("");   // ML per token (limit only)
  const [mlAmount, setMlAmount] = useState(""); // ML to spend (buy market)
  const [loading, setLoading] = useState(false);
  const [error, setError]   = useState<string | null>(null);
  const [totp, setTotp]     = useState("");
  const [uncertain, setUncertain] = useState(false);
  const totpRef             = useRef<HTMLInputElement>(null);

  // A click on an order-book row drops its price/size into this form as a
  // limit order. The object identity changes per click, so repeated
  // clicks on the SAME row re-apply (and overwrite any edits).
  useEffect(() => {
    if (!prefill) return;
    setSide(prefill.side);
    setType("limit");
    setPrice(prefill.price);
    setAmount(prefill.amount);
  }, [prefill]);

  const effectiveTokenId = selectedTokenId ?? tokenId;
  const effectiveTicker  = selectedTokenId ? ticker : (tokenId ? tokenId.slice(0, 8) + "…" : "TOKEN");

  // Best prices from the loaded pair order book
  const bestAsk = selectedTokenId ? pairAsks[0] : undefined;
  const bestBid = selectedTokenId ? pairBids[0] : undefined;

  const bestAskPrice = bestAsk?.existing_order_data
    ? calcPrice(bestAsk.existing_order_data.ask_balance.decimal, bestAsk.existing_order_data.give_balance.decimal)
    : null;
  const bestBidPrice = bestBid?.existing_order_data
    ? calcPrice(bestBid.existing_order_data.give_balance.decimal, bestBid.existing_order_data.ask_balance.decimal)
    : null;

  // Exact decimal product: what this shows is what the order submits, so a
  // user buying 1,000,000 tokens at price 10 sees 10000000 - not the "1"
  // the old float-toPrecision+strip produced.
  const totalML = amount && price ? mulDecimal(amount, price) : null;

  const estTokens = mlAmount && bestAskPrice && bestAskPrice !== "-"
    ? divDecimal(mlAmount, bestAskPrice, 6)
    : null;

  const estML = amount && bestBidPrice && bestBidPrice !== "-"
    ? mulDecimal(amount, bestBidPrice)
    : null;

  // Same exact-decimal rule the submit path enforces: a lenient
  // parseFloat() here lets '1e5' reach the button and burn a TOTP code on
  // a request the daemon is guaranteed to reject.
  const canSubmit = !loading && !uncertain && !!effectiveTokenId && totp.length === 6 && (
    type === "limit"
      ? (mulDecimal(amount, "1") !== null && Number(amount) > 0 &&
         mulDecimal(price, "1") !== null && Number(price) > 0 &&
         // Token legs (give on sell, ask on buy) honor the pair token's
         // own precision - 18dp-generic gates let knowable rejections
         // through to burn the code.
         isValidAmount(amount, pairDecimals) &&
         // The limit order's Coin leg is the ML total: the coin's own
         // precision cap (11 dp) applies to the PRODUCT, not just the
         // inputs - a 26-dp total would 400 after the code check.
         isValidAmount(mulDecimal(amount, price) ?? "", 11))
      : side === "buy"
        ? (mulDecimal(mlAmount, "1") !== null && Number(mlAmount) > 0 &&
           isValidAmount(mlAmount, 11) && !!bestAsk)
        : (mulDecimal(amount, "1") !== null && Number(amount) > 0 &&
           isValidAmount(amount, pairDecimals) && !!bestBid)
  );

  const failTotp = () => {
    // The code was consumed by a rejected transaction - clear it and let the
    // user paste a fresh one.
    setTotp("");
    setTimeout(() => totpRef.current?.focus(), 0);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmitting(true);
    setLoading(true);
    setError(null);
    try {
      await submitWithToast(async () => {
        if (type === "limit") {
          // Exact product, no float artifacts: 0.1 * 0.3 is "0.03", not the
          // "0.30000000000000004" the daemon rejects after a wasted TOTP code.
          const total = mulDecimal(amount, price);
          if (total === null) throw new Error("Invalid amount or price");
          // Token legs honor the pair token's precision: a 3-dp amount on a
          // 2-decimal token is a guaranteed daemon rejection after the
          // code check (the API gate is 18dp-generic).
          if (!isValidAmount(amount, pairDecimals)) {
            throw new Error(`Amount supports up to ${pairDecimals} decimal places for ${ticker}`);
          }
          // Re-checked at submit: fields can change between the last
          // render and this handler, and a >11-dp ML total is a
          // guaranteed daemon rejection after the code check.
          if (!isValidAmount(total, 11)) {
            throw new Error("The ML total supports up to 11 decimal places - adjust the amount or price");
          }
          // conclude_address is required - fetch a fresh receive address
          const addrRes = await rpc<{ address: string }>("address_new", { account: account.index });
          const r = await stakeTrade({
            action: "order_create",
            params: {
              account: account.index,
              give: side === "buy"
                ? { type: "Coin", content: { amount: { decimal: total } } }
                : { type: "Token", content: { id: effectiveTokenId, amount: { decimal: amount } } },
              ask: side === "buy"
                ? { type: "Token", content: { id: effectiveTokenId, amount: { decimal: amount } } }
                : { type: "Coin", content: { amount: { decimal: total } } },
              conclude_address: addrRes.address,
              options: {},
            },
          }, totp);
          if (!r.ok) {
            if (r.outcome_unknown) setUncertain(true);
            if (r.code_consumed || r.outcome_unknown) failTotp();
            throw new Error(r.error);
          }
          return r.results[0]?.tx_id as string ?? "submitted";
        } else {
          // Market: fill the best available order on the opposite side
          const targetOrder = side === "buy" ? bestAsk : bestBid;
          if (!targetOrder) throw new Error("No orders available to fill");
          // buy market → fill ask → provide ML (what the ask order asks for)
          // sell market → fill bid → provide Token (what the bid order asks for)
          const fillAmt = side === "buy" ? mlAmount : amount;
          // Guard BEFORE the TOTP burn: a malformed amount ('1e5') must
          // fail client-side, not server-side after the code is spent.
          if (mulDecimal(fillAmt, "1") === null || !(Number(fillAmt) > 0)) {
            throw new Error("Enter a plain decimal amount (e.g. 12.5)");
          }
          // Market sells exchange tokens - honor the pair token's decimals.
          if (side === "sell" && !isValidAmount(fillAmt, pairDecimals)) {
            throw new Error(`Amount supports up to ${pairDecimals} decimal places for ${ticker}`);
          }
          // Cap at the target order's remaining ask (both sides): the ask
          // order's ask_balance is what it still wants (ML for a buy, tokens
          // for a sell). Overfilling is a guaranteed chainstate rejection
          // (OrderOverbid) after the code is spent.
          const remaining = targetOrder.existing_order_data?.ask_balance.decimal;
          if (
            remaining !== undefined &&
            mulDecimal(remaining, "1") !== null &&
            Number(fillAmt) > Number(remaining)
          ) {
            throw new Error(`Order only has ${remaining} ${side === "buy" ? "ML" : ticker} remaining - reduce the amount`);
          }
          const r = await stakeTrade({
            action: "order_fill",
            params: {
              account: account.index,
              order_id: targetOrder.order_id,
              fill_amount_in_ask_currency: { decimal: fillAmt },
              output_address: null,
              options: {},
            },
          }, totp);
          if (!r.ok) {
            if (r.outcome_unknown) setUncertain(true);
            if (r.code_consumed || r.outcome_unknown) failTotp();
            throw new Error(r.error);
          }
          return r.results[0]?.tx_id as string ?? "submitted";
        }
      }, watchTx);

      onClose();
      if (type === "limit") onCreated(); else onPairRefresh();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
      onSubmitting(false);
    }
  };

  const inputCls = "w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600 disabled:opacity-50";

  return createPortal(
    <ModalOverlay label="Place Order" onClose={onClose} dismissible={!loading} maxHeight="max-h-[90dvh]">
    <form onSubmit={handleSubmit} className="space-y-4 overflow-y-auto overscroll-contain p-5">
      <h2 className="text-lg font-semibold text-gray-100">Place Order</h2>
      <p className="break-all text-sm text-gray-300"><bdi>{tradingAccountLabel(account)}</bdi></p>
      {selectedTokenId && <p className="break-all font-mono text-xs text-gray-400">{selectedTokenId}</p>}
      <fieldset disabled={loading || uncertain} className="space-y-4 min-w-0">

      {/* Side tabs */}
      <div className="flex flex-wrap rounded-lg overflow-hidden border border-gray-700 w-fit">
        <button type="button" onClick={() => { setSide('buy'); setTotp(''); }}
          className={`px-6 py-2 text-sm font-semibold transition-colors ${
            side === "buy" ? "bg-green-700 text-white" : "bg-gray-800 text-gray-400 hover:text-gray-200"
          }`}>Buy {effectiveTicker} with ML</button>
        <button type="button" onClick={() => { setSide('sell'); setTotp(''); }}
          className={`px-6 py-2 text-sm font-semibold transition-colors ${
            side === "sell" ? "bg-red-700 text-white" : "bg-gray-800 text-gray-400 hover:text-gray-200"
          }`}>Sell {effectiveTicker} for ML</button>
      </div>

      {/* Order type underline tabs */}
      <div className="flex gap-4 border-b border-gray-800 pb-0">
        {(["limit", "market"] as const).map(t => (
          <button key={t} type="button" onClick={() => { setType(t); setTotp(''); }}
            className={`pb-2 text-xs font-medium capitalize transition-colors border-b-2 -mb-px ${
              type === t ? "border-mint-500 text-mint-400" : "border-transparent text-gray-500 hover:text-gray-300"
            }`}>{t}</button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-red-700 bg-red-900/30 p-3 text-red-300 text-sm" role="alert">{error}</div>
      )}

      {/* ── Balance display ── */}
      {(mlBalance !== null || tokenBalance !== null) && (
        <div className="flex gap-4 rounded-lg bg-gray-800/60 border border-gray-700/50 px-3 py-2 text-xs">
          <span className="text-gray-500">
            ML: <span className={`font-mono ${side === "buy" ? "text-gray-200" : "text-gray-400"}`}>
              {mlBalance ?? "…"}
            </span>
          </span>
          {selectedTokenId && (
            <span className="text-gray-500">
              {ticker}: <span className={`font-mono ${side === "sell" ? "text-gray-200" : "text-gray-400"}`}>
                {tokenBalance ?? "…"}
              </span>
            </span>
          )}
        </div>
      )}

      {/* Manual token ID input when no pair is selected */}
      {!selectedTokenId && (
        <div className="space-y-1.5">
          <label className="block text-xs text-gray-400">Token ID</label>
          <input aria-label="Token ID" type="text" placeholder="mmltk1…"
            value={tokenId} onChange={e => setTokenId(e.target.value)}
            className={inputCls} />
        </div>
      )}

      {/* ── Limit order inputs ── */}
      {type === "limit" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="block text-xs text-gray-400">{effectiveTicker} amount</label>
              <input aria-label={`${effectiveTicker} amount`} type="number" min="0" step="any" placeholder="0.0"
                value={amount} onChange={e => setAmount(e.target.value)} disabled={loading}
                className={inputCls} />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs text-gray-400">Price (ML/{effectiveTicker})</label>
              <input aria-label={`Price (ML/${effectiveTicker})`} type="number" min="0" step="any" placeholder="0.0"
                value={price} onChange={e => setPrice(e.target.value)} disabled={loading}
                className={inputCls} />
            </div>
          </div>
          {totalML && (
            <p className="text-xs text-gray-500">
              Total ML: <span className="font-mono text-gray-300">{totalML}</span>
            </p>
          )}
        </div>
      )}

      {/* ── Market buy inputs ── */}
      {type === "market" && side === "buy" && (
        <div className="space-y-3">
          {bestAskPrice
            ? <p className="text-xs text-gray-500">Best ask: <span className="font-mono text-green-400">{bestAskPrice} ML/{effectiveTicker}</span></p>
            : selectedTokenId && <p className="text-xs text-amber-400">No asks available - load the order book first.</p>
          }
          <div className="space-y-1.5">
            <label className="block text-xs text-gray-400">ML to spend</label>
            <input aria-label="ML to spend" type="number" min="0" step="any" placeholder="0.0"
              value={mlAmount} onChange={e => setMlAmount(e.target.value)} disabled={loading}
              className={inputCls} />
          </div>
          {estTokens && (
            <p className="text-xs text-gray-500">
              Est. receive: <span className="font-mono text-gray-300">{estTokens} {effectiveTicker}</span>
            </p>
          )}
        </div>
      )}

      {/* ── Market sell inputs ── */}
      {type === "market" && side === "sell" && (
        <div className="space-y-3">
          {bestBidPrice
            ? <p className="text-xs text-gray-500">Best bid: <span className="font-mono text-red-400">{bestBidPrice} ML/{effectiveTicker}</span></p>
            : selectedTokenId && <p className="text-xs text-amber-400">No bids available - load the order book first.</p>
          }
          <div className="space-y-1.5">
            <label className="block text-xs text-gray-400">{effectiveTicker} to sell</label>
            <input aria-label={`${effectiveTicker} to sell`} type="number" min="0" step="any" placeholder="0.0"
              value={amount} onChange={e => setAmount(e.target.value)} disabled={loading}
              className={inputCls} />
          </div>
          {estML && (
            <p className="text-xs text-gray-500">
              Est. receive: <span className="font-mono text-gray-300">{estML} ML</span>
            </p>
          )}
        </div>
      )}

      <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={loading} />

      <button type="submit" disabled={!canSubmit}
        className={`w-full rounded-lg px-4 py-2.5 text-sm font-semibold text-white transition-colors disabled:opacity-50 flex items-center justify-center gap-2 ${
          side === "buy" ? "bg-green-700 hover:bg-green-600" : "bg-red-700 hover:bg-red-600"
        }`}>
        {loading && (
          <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" strokeOpacity="0.25" />
            <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        )}
        {loading ? "Submitting…" : `${side === "buy" ? "Buy" : "Sell"} ${type === "limit" ? "Limit" : "Market"}`}
      </button>
      </fieldset>
      <button type="button" disabled={loading} onClick={onClose} className="min-h-11 w-full rounded-lg border border-gray-700 text-sm text-gray-200">{uncertain ? 'Close' : 'Cancel'}</button>
    </form>
    </ModalOverlay>, document.body,
  );
}

// ── Fill order form ───────────────────────────────────────────────────────────

// ── My orders ─────────────────────────────────────────────────────────────────

function MyOrderRow({ order, onAction, tickerMap, showOwner }: {
  order: OwnedOrder;
  showOwner: boolean;
  onAction: () => void;
  tickerMap: Map<string, string>;
}) {
  const [action, setAction] = useState<'order_freeze' | 'order_conclude' | null>(null);

  const data = order.existing_order_data;
  const isConcluded = order.is_marked_as_concluded_in_wallet || !data;
  const isFrozen    = data?.is_frozen || order.is_marked_as_frozen_in_wallet;

  return (
    <div className="rounded-xl bg-gray-900 border border-gray-800 p-4 space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          {showOwner && <p className="break-all text-sm text-gray-300"><bdi>{tradingAccountLabel(order.owner)}</bdi></p>}
          <p className="text-xs text-gray-500 mb-0.5">Order ID</p>
          <span className="inline-flex items-center gap-1 flex-wrap">
            <span className="font-mono text-xs text-mint-400 break-all">{order.order_id}</span>
            <CopyButton value={order.order_id} title="Copy order ID" />
          </span>
        </div>
        <div className="flex gap-2 shrink-0">
          {!isConcluded && !isFrozen && (
            <button type="button" aria-haspopup="dialog" onClick={() => setAction('order_freeze')}
              className="rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 px-3 py-1.5 text-xs
                         font-medium text-gray-300 transition-colors disabled:opacity-40">
              Freeze
            </button>
          )}
          {!isConcluded && (
            <button type="button" aria-haspopup="dialog" onClick={() => setAction('order_conclude')}
              className="rounded-lg bg-red-900/40 hover:bg-red-800/60 border border-red-800 px-3 py-1.5 text-xs
                         font-medium text-red-300 transition-colors disabled:opacity-40">
              Conclude
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
        <div>
          <p className="text-xs text-gray-500 mb-0.5">Give</p>
          <p className="font-mono text-gray-200">
            {currencyAmount(order.initially_given)}
            <span className="text-gray-500 text-xs ml-1">{currencyLabel(order.initially_given, tickerMap)}</span>
          </p>
        </div>
        <div>
          <p className="text-xs text-gray-500 mb-0.5">Ask</p>
          <p className="font-mono text-gray-200">
            {currencyAmount(order.initially_asked)}
            <span className="text-gray-500 text-xs ml-1">{currencyLabel(order.initially_asked, tickerMap)}</span>
          </p>
        </div>
        {data && (
          <>
            <div>
              <p className="text-xs text-gray-500 mb-0.5">Remaining give</p>
              <p className="font-mono text-gray-200">
                {data.give_balance.decimal}
                <span className="text-gray-500 text-xs ml-1">{currencyLabel(order.initially_given, tickerMap)}</span>
              </p>
            </div>
            <div>
              <p className="text-xs text-gray-500 mb-0.5">Remaining ask</p>
              <p className="font-mono text-gray-200">
                {data.ask_balance.decimal}
                <span className="text-gray-500 text-xs ml-1">{currencyLabel(order.initially_asked, tickerMap)}</span>
              </p>
            </div>
          </>
        )}
      </div>

      <div className="flex items-center gap-2">
        {isConcluded && <span className="text-xs text-gray-600">Concluded</span>}
        {isFrozen && <span className="text-xs bg-blue-900/40 text-blue-300 border border-blue-800 rounded px-1.5 py-0.5">frozen</span>}
        {data && !isConcluded && (
          <span className="text-xs text-gray-600">Created {formatTimestamp(data.creation_timestamp.timestamp)}</span>
        )}
      </div>

      {action && <AuthenticatedActionDialog title={action === 'order_freeze' ? 'Freeze order' : 'Conclude order'}
        destructive onClose={() => setAction(null)} onSubmit={async (_, code) => {
          if (isConcluded || (action === 'order_freeze' && isFrozen)) throw new Error('This order changed. Refresh before continuing.');
          const result = await submitStakeTrade({ action, params: { account: order.owner.index, order_id: order.order_id } }, code);
          if (!result.ok) return { ...result, error: friendlyError(new Error(result.error)) };
          onAction();
          return result;
        }}>
        <p className="break-all text-sm text-gray-300"><bdi>{tradingAccountLabel(order.owner)}</bdi></p>
        <p className="text-sm text-gray-300 break-all">Order ID: {order.order_id}</p>
        <p className="text-sm text-amber-300">{action === 'order_freeze' ? 'Freeze this order to prevent further fills. Network fees apply.' : 'Close this order and settle the remaining balance to your wallet.'}</p>
      </AuthenticatedActionDialog>}
    </div>
  );
}

// ── Pair order book row ───────────────────────────────────────────────────────

/**
 * A single row in the pair order book.
 *
 * `side === "ask"`: order gives Token, asks ML  → user provides ML to fill
 * `side === "bid"`: order gives ML, asks Token  → user provides Token to fill
 */
function PairBookRow({
  order,
  side,
  ticker,
  onTake,
}: {
  order: OrderInfo;
  side: "ask" | "bid";
  ticker: string;
  /** Never executes: hands the price/size to the place-order form. */
  onTake: (price: string, amount: string, takeSide: "buy" | "sell") => void;
}) {
  const data = order.existing_order_data;
  if (!data || data.is_frozen || order.is_marked_as_concluded_in_wallet) return null;

  // For asks (give Token → ask ML): token qty = give_balance, ML qty = ask_balance
  // For bids (give ML → ask Token): ML qty = give_balance, token qty = ask_balance
  const tokenQty  = side === "ask" ? data.give_balance.decimal : data.ask_balance.decimal;
  const mlQty     = side === "ask" ? data.ask_balance.decimal  : data.give_balance.decimal;
  const price     = calcPrice(mlQty, tokenQty);
  // Taking an ask = you buy the token; taking a bid = you sell it.
  const takeSide  = side === "ask" ? "buy" : "sell";

  return (
    <tr className="relative hover:bg-gray-800/40 focus-within:bg-gray-800/40 transition-colors">
      <td className={`px-3 py-2.5 font-mono text-sm ${side === "ask" ? "text-red-300" : "text-mint-300"}`}>{price}</td>
      <td className="px-3 py-2.5 font-mono text-sm text-gray-300">{tokenQty}</td>
      <td className="px-3 py-2.5 font-mono text-sm text-gray-400">{mlQty}</td>
      <td className="px-3 py-2.5">
        <button
          onClick={() => onTake(price, tokenQty, takeSide)}
          aria-label={`Prepare ${takeSide} order for ${tokenQty} at ${price} ML`}
          aria-haspopup="dialog"
          className="whitespace-nowrap px-2 text-sm font-medium text-mint-400 after:absolute after:inset-0 after:content-['']"
        >
          Fill form
        </button>
      </td>
    </tr>
  );
}

// ── Aggregated depth view ───────────────────────────────────────────────────

function DepthStrip({ asks, bids, ticker }: { asks: OrderInfo[]; bids: OrderInfo[]; ticker: string }) {
  // Best level first per side; the ask column renders reversed so the two
  // best prices sit next to each other across the spread, like an exchange book.
  const askLvls = aggregateLevels(asks, "ask").slice(0, 6);
  const bidLvls = aggregateLevels(bids, "bid").slice(0, 6);
  if (askLvls.length === 0 && bidLvls.length === 0) return null;

  const bestAsk = askLvls[0]?.price ?? 0;
  const bestBid = bidLvls[0]?.price ?? 0;
  const hasBoth = bestAsk > 0 && bestBid > 0;
  const spread = hasBoth ? bestAsk - bestBid : null;
  // Bars plot CUMULATIVE depth, so normalize by the largest cumulative total,
  // not the largest single level - otherwise every side whose running total
  // passes its biggest level clips at 100% and one-sided/deep books all look
  // equally saturated.
  const askCum = askLvls.reduce((s, l) => s + l.mlTotal, 0);
  const bidCum = bidLvls.reduce((s, l) => s + l.mlTotal, 0);
  const maxMl = Math.max(askCum, bidCum, 0);

  const LevelColumn = ({ levels, side }: { levels: typeof askLvls; side: "ask" | "bid" }) => {
    let cumulative = 0;
    const rows = side === "ask" ? [...levels].reverse() : levels;
    return (
      <div>
        <div className="text-xs text-gray-500 mb-1.5 uppercase tracking-wider">
          {side === "ask" ? "Sell depth" : "Buy depth"}
        </div>
        {rows.length === 0 ? (
          <p className="text-xs text-gray-600">No orders.</p>
        ) : (
          <div className="space-y-1">
            {rows.map(l => {
              cumulative += l.mlTotal;
              return (
                <div key={l.price} className="relative rounded px-2 py-1 text-xs font-mono overflow-hidden">
                  <div
                    aria-hidden
                    className={`absolute inset-y-0 left-0 ${side === "ask" ? "bg-red-900/30" : "bg-mint-900/30"}`}
                    style={{ width: `${maxMl > 0 ? Math.min((cumulative / maxMl) * 100, 100) : 0}%` }}
                  />
                  <div className="relative flex justify-between gap-2">
                    <span className={side === "ask" ? "text-red-300" : "text-mint-300"}>{fmtQty(l.price)}</span>
                    <span className="text-gray-400">{fmtQty(l.mlTotal)} ML</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
      <div className="grid grid-cols-2 gap-6">
        <LevelColumn levels={askLvls} side="ask" />
        <LevelColumn levels={bidLvls} side="bid" />
      </div>
      {spread !== null && (
        <p className="mt-3 text-xs text-gray-500 text-center">
          Spread <span className="font-mono text-gray-300">{fmtQty(spread)}</span> ML · mid{" "}
          <span className="font-mono text-gray-300">{fmtQty((bestAsk + bestBid) / 2)}</span> ML
          {askLvls.some(l => l.count > 1) || bidLvls.some(l => l.count > 1)
            ? " · levels group orders at the same price"
            : ""}
        </p>
      )}
    </div>
  );
}

// ── Pair order book panel ─────────────────────────────────────────────────────

function PairBookPanel({
  title,
  orders,
  side,
  ticker,
  colorClass,
  onTake,
}: {
  title: string;
  orders: OrderInfo[];
  side: "ask" | "bid";
  ticker: string;
  colorClass: string;
  onTake: (price: string, amount: string, takeSide: "buy" | "sell") => void;
}) {
  return (
    <div className="rounded-xl border border-gray-800 overflow-x-auto">
      <div className={`px-4 py-2 border-b border-gray-800 text-xs font-semibold uppercase tracking-wider ${colorClass}`}>
        {title}
      </div>
      {orders.length === 0 ? (
        <p className="px-4 py-4 text-sm text-gray-500">No orders.</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-gray-500 border-b border-gray-800">
              <th className="px-3 py-2">Price (ML/{ticker})</th>
              <th className="px-3 py-2">{ticker} amount</th>
              <th className="px-3 py-2">ML total</th>
              <th className="px-3 py-2">Take</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/60">
            {orders.map(o => (
              <PairBookRow key={o.order_id} order={o} side={side} ticker={ticker} onTake={onTake} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

interface Props {
  context: AccountContext;
  initialOwnOrders: OwnedOrder[];
  balanceTokens?: { tokenId: string; ticker: string; decimals: number }[];
  initialTokenId?: string | null;
}

export default function OrderBook({ context, initialOwnOrders, balanceTokens = [], initialTokenId = null }: Props) {
  const account = context.scope === 'all' ? null : context.accounts[context.scope];
  const [ownOrders, setOwnOrders] = useState(initialOwnOrders);

  // ── Pair selector state ──
  const [favourites, setFavourites] = useState<FavouriteEntry[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [pairAsks, setPairAsks] = useState<OrderInfo[]>([]); // give Token, ask ML
  const [pairBids, setPairBids] = useState<OrderInfo[]>([]); // give ML, ask Token
  const [pairLoading, setPairLoading] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [mlBalance, setMlBalance] = useState<string | null>(null);
  const [tokenBalance, setTokenBalance] = useState<string | null>(null);
  // Client-resolved decimals for the SELECTED pair: the SSR balance lookup
  // only covers held tokens, so a zero-balance pair would otherwise fall
  // back to the 18-generic gate and let a knowable daemon rejection burn a
  // TOTP code. Resolved on every pair load alongside the book.
  const [pairDecimalsOverride, setPairDecimalsOverride] = useState<number | null>(null);
  // Incremented each time a new pair is selected; loadPairOrders checks it before
  // writing state so stale in-flight responses are silently discarded.
  const loadSeqRef = useRef(0);
  const activePair = useRef<string | null>(null);

  // Extra tickers resolved from order token IDs not already in favourites
  const resolvedTokenIds = useRef(new Set<string>());
  const [extraTickers, setExtraTickers] = useState<Map<string, string>>(new Map());

  // My Orders filter state
  const [filterText, setFilterText] = useState('');
  const [filterStatus, setFilterStatus] = useState<'all' | 'active' | 'concluded' | 'frozen'>('all');
  const [filterDir, setFilterDir] = useState<'all' | 'buy' | 'sell'>('all');

  // Copying a row opens a draft, never submits it.
  const [placing, setPlacing] = useState(false);
  const [bookPrefill, setBookPrefill] = useState<{
    side: "buy" | "sell"; price: string; amount: string;
  } | null>(null);
  const takeFromBook = (price: string, amount: string, side: "buy" | "sell") => {
    setBookPrefill({ side, price, amount });
    setPlacing(true);
  };

  useEffect(() => {
    if (!account) return;
    (async () => {
      // Load from server-side prefs (same store as Token Management page)
      let favs = await loadFavourites();

      // Auto-star any tokens that have a balance - merge into favourites
      if (balanceTokens.length > 0) {
        const existingIds = new Set(favs.map(f => f.tokenId));
        const newEntries = balanceTokens.filter(t => !existingIds.has(t.tokenId));
        if (newEntries.length > 0) {
          favs = [...newEntries, ...favs];
          saveFavourites(favs);
        }
      }

      // Resolve types and tickers for all favourites.
      // NFTs are filtered out - the order book only supports fungible token pairs.
      const allIds = favs.map(f => f.tokenId);
      if (allIds.length === 0 && !initialTokenId) { setFavourites(favs); return; }

      try {
        // Batched calls, aligned by each result's own token_id.
        const infoMap = await getTokensInfoByIds(allIds);
        const tickerUpdates = new Map<string, string>();
        const nftIds = new Set<string>();
        infoMap.forEach((info, id) => {
          if (!info) return;
          if (info.type !== "FungibleToken") { nftIds.add(id); return; }
          const ticker = info.content.token_ticker?.text ?? null;
          if (ticker) tickerUpdates.set(id, ticker);
        });
        // Strip NFTs and update tickers; persist cleaned list to server prefs
        const fungibleFavs = favs
          .filter(f => !nftIds.has(f.tokenId))
          .map(f => tickerUpdates.has(f.tokenId) ? { ...f, ticker: tickerUpdates.get(f.tokenId)! } : f);
        // If a specific token was requested (e.g. from /balances Buy/Sell), ensure
        // it's in the list and select it - add it to favourites if not already there.
        let finalFavs = fungibleFavs;
        if (initialTokenId && !fungibleFavs.some(f => f.tokenId === initialTokenId)) {
          try {
            const [info] = await rpc<[{ type: string; content: { token_ticker?: { text: string | null } } } | null]>(
              "node_get_tokens_info", { token_ids: [initialTokenId] }
            );
            if (info?.type === "FungibleToken") {
              const ticker = info.content.token_ticker?.text ?? initialTokenId.slice(0, 8) + "…";
              finalFavs = [{ tokenId: initialTokenId, ticker }, ...fungibleFavs];
            }
          } catch { /* leave finalFavs as-is */ }
        }

        saveFavourites(finalFavs);
        setFavourites(finalFavs);
        // Priority: 1) requested token, 2) token with balance, 3) first fungible fav
        const autoSelect = initialTokenId ?? balanceTokens[0]?.tokenId ?? finalFavs[0]?.tokenId ?? null;
        if (autoSelect) handlePairChange(autoSelect);
      } catch {
        setFavourites(favs);
        const autoSelect = initialTokenId ?? balanceTokens[0]?.tokenId ?? favs[0]?.tokenId ?? null;
        if (autoSelect) handlePairChange(autoSelect);
      }
    })();
  }, []);

  // Resolve tickers for any token IDs appearing in own orders that aren't in favourites
  useEffect(() => {
    const tokenIds = new Set<string>();
    for (const o of ownOrders) {
      if (o.initially_given.type === 'Token') tokenIds.add(o.initially_given.content.id);
      if (o.initially_asked.type === 'Token') tokenIds.add(o.initially_asked.content.id);
    }
    if (tokenIds.size === 0) return;

    const favIds = new Set(favourites.map(f => f.tokenId));
    const unknownIds = [...tokenIds].filter(
      id => !favIds.has(id) && !resolvedTokenIds.current.has(id)
    );
    if (unknownIds.length === 0) return;

    unknownIds.forEach(id => resolvedTokenIds.current.add(id));

    // Batched calls, aligned by each result's own token_id.
    getTokensInfoByIds(unknownIds).then(infoMap => {
      const newMap = new Map<string, string>();
      infoMap.forEach((info, id) => {
        if (!info) return;
        const ticker = info.type === 'FungibleToken'
          ? (info.content.token_ticker?.text ?? null)
          : (info.content.metadata?.ticker?.text ?? info.content.metadata?.name?.text ?? null);
        if (ticker) newMap.set(id, ticker);
      });
      if (newMap.size > 0) setExtraTickers(prev => new Map([...prev, ...newMap]));
    }).catch(() => {});
  }, [ownOrders, favourites]);

  const rawTicker = favourites.find(f => f.tokenId === selectedTokenId)?.ticker ?? "???";
  const selectedTicker = rawTicker === "???" ? (selectedTokenId?.slice(0, 12) + "…") : rawTicker;

  // Combined ticker map for My Orders: favourites + any extra tickers resolved for order tokens
  const tickerMap = new Map<string, string>([
    ...favourites
      .filter(f => f.ticker && f.ticker !== '???')
      .map(f => [f.tokenId, f.ticker] as [string, string]),
    ...extraTickers,
  ]);

  const loadPairOrders = async (tokenId: string) => {
    // A previous form's submission can finish after the pair has changed.
    if (!account || activePair.current !== tokenId) return;
    const seq = ++loadSeqRef.current;
    setPairLoading(true);
    setPairError(null);
    try {
      const tokenCurrency = { type: "Token", content: tokenId };
      const [asksRaw, bidsRaw, balance, infoMap] = await Promise.all([
        // Asks: give Token, ask ML - sorted by price ascending (cheapest ask first)
        rpc<ActiveOrderRaw[]>("order_list_all_active", {
          account: account.index,
          ask_currency: { type: "Coin" },
          give_currency: tokenCurrency,
        }),
        // Bids: give ML, ask Token - sorted by price descending (highest bid first)
        rpc<ActiveOrderRaw[]>("order_list_all_active", {
          account: account.index,
          ask_currency: tokenCurrency,
          give_currency: { type: "Coin" },
        }),
        rpc<{ coins: { decimal: string }; tokens: Record<string, { decimal: string }> }>(
          "account_balance", { account: account.index, utxo_states: ["Confirmed"], with_locked: "Unlocked" }
        ),
        // Decimals come from token info, not the balance list: a zero-balance
        // pair has no balance entry at all.
        getTokensInfoByIds([tokenId]),
      ]);

      // Discard if a newer request was started while we were awaiting
      if (seq !== loadSeqRef.current) return;

      const info = infoMap.get(tokenId) ?? null;
      if (info?.type === "FungibleToken") {
        setPairDecimalsOverride(info.content.number_of_decimals);
      } else {
        setPairDecimalsOverride(null);
      }

      setMlBalance(balance.coins.decimal);
      setTokenBalance(balance.tokens[tokenId]?.decimal ?? "0");

      const asks = asksRaw.map(normalizeActiveOrder);
      const bids = bidsRaw.map(normalizeActiveOrder);

      // Rank by EXACT decimal comparison (cross-multiplied atom integers):
      // float division can collapse two distinct prices to the same double,
      // and the tie then lets a market buy fill the wrong (more expensive)
      // order. Display formatting elsewhere still uses floats.
      const priceCmp = (a: OrderInfo, b: OrderInfo, side: "ask" | "bid") => {
        const dec = (o: OrderInfo) => {
          const d = o.existing_order_data;
          if (!d) return { ml: "0", tok: "0" };
          return side === "ask"
            ? { ml: d.ask_balance.atoms, tok: d.give_balance.atoms }
            : { ml: d.give_balance.atoms, tok: d.ask_balance.atoms };
        };
        const da = dec(a);
        const db = dec(b);
        // ml/tok compare: da.ml * db.tok vs db.ml * da.tok
        const lhs = BigInt(da.ml) * BigInt(db.tok);
        const rhs = BigInt(db.ml) * BigInt(da.tok);
        return lhs === rhs ? 0 : lhs < rhs ? -1 : 1;
      };

      setPairAsks(asks.sort((a, b) => priceCmp(a, b, "ask")));
      setPairBids(bids.sort((a, b) => priceCmp(b, a, "bid")));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setPairError(friendlyError(err));
    } finally {
      if (seq === loadSeqRef.current) setPairLoading(false);
    }
  };

  const handlePairChange = (tokenId: string) => {
    if (submittingRef.current) return;
    const id = tokenId || null;
    activePair.current = id;
    ++loadSeqRef.current;
    setPairLoading(false);
    setPairError(null);
    setSelectedTokenId(id);
    setTokenBalance(null);
    setPairAsks([]);
    setPairBids([]);
    // Drop the previous pair's decimals NOW: deselection loads nothing, so
    // the stale override would otherwise validate manual-token orders
    // against the wrong precision (false rejections one way, a burned TOTP
    // the other) until some future pair load replaced it.
    setPairDecimalsOverride(null);
    // The form is keyed by pair; never reapply a previous row's terms.
    setBookPrefill(null);
    setPlacing(false);
    if (id) loadPairOrders(id);
  };

  const refreshOwn = async () => {
    try {
      const orders = await loadOwnOrders(context, account => rpc<OrderInfo[]>("order_list_own", { account }));
      setOwnOrders(orders);
    } catch { /* ignore */ }
  };

  const activeOwn = ownOrders.filter(o =>
    !o.is_marked_as_concluded_in_wallet && o.existing_order_data && !o.existing_order_data.is_frozen
  );

  const filteredOrders = ownOrders.filter(o => {
    const data = o.existing_order_data;
    const isConcluded = o.is_marked_as_concluded_in_wallet || !data;
    const isFrozen    = data?.is_frozen || o.is_marked_as_frozen_in_wallet;
    const isActive    = !isConcluded && !isFrozen;

    if (filterStatus === 'active'    && !isActive)    return false;
    if (filterStatus === 'concluded' && !isConcluded) return false;
    if (filterStatus === 'frozen'    && !isFrozen)    return false;

    const isBuy = o.initially_given.type === 'Coin'; // gave ML → buying token
    if (filterDir === 'buy'  && !isBuy) return false;
    if (filterDir === 'sell' &&  isBuy) return false;

    if (filterText) {
      const q = filterText.toLowerCase();
      const giveLabel = currencyLabel(o.initially_given, tickerMap).toLowerCase();
      const askLabel  = currencyLabel(o.initially_asked, tickerMap).toLowerCase();
      const giveId = o.initially_given.type === 'Token' ? o.initially_given.content.id.toLowerCase() : '';
      const askId  = o.initially_asked.type === 'Token' ? o.initially_asked.content.id.toLowerCase() : '';
      if (!o.order_id.toLowerCase().includes(q) &&
          !giveLabel.includes(q) && !askLabel.includes(q) &&
          !giveId.includes(q) && !askId.includes(q)) return false;
    }

    return true;
  });

  return (
    <div className="space-y-8">

      {account && <>
      {/* ── Pair selector ── */}
      <section>
        <h2 className="text-base font-semibold text-gray-200 mb-3">Order Book</h2>
        <div className="rounded-xl bg-gray-900 border border-gray-800 p-4">
          {favourites.length === 0 ? (
            <a href={accountPath('/token-management', account.index)} className="block text-sm text-gray-300 hover:text-white">
              Your watchlist is empty. <span className="text-mint-400 underline">Find tokens to trade</span>
            </a>
          ) : (
            <div className="flex items-center gap-3 flex-wrap">
              <label htmlFor="trading-pair" className="text-sm text-gray-400 shrink-0">Trading pair</label>
              <select id="trading-pair"
                disabled={submitting}
                value={selectedTokenId ?? ""}
                onChange={e => handlePairChange(e.target.value)}
                className="rounded-lg bg-gray-800 border border-gray-700 text-gray-100 px-3 py-2 text-sm
                           focus:outline-none focus:ring-2 focus:ring-mint-600"
              >
                <option value="">- Select pair -</option>
                {favourites.map(f => (
                  <option key={f.tokenId} value={f.tokenId}>
                    {f.ticker === "???" ? f.tokenId.slice(0, 12) + "…" : f.ticker} / ML
                  </option>
                ))}
              </select>
              {selectedTokenId && (
                <button
                  onClick={() => loadPairOrders(selectedTokenId)}
                  disabled={pairLoading}
                  className="rounded-lg bg-gray-800 hover:bg-gray-700 border border-gray-700 px-3 py-2 text-xs
                             font-medium text-gray-300 transition-colors disabled:opacity-50"
                >
                  {pairLoading ? "Loading…" : "Refresh"}
                </button>
              )}
            </div>
          )}
        </div>

        {/* ── Order book tables ── */}
        {selectedTokenId && (
          <div className="mt-4 space-y-4">
            {pairError && (
              <div className="rounded-lg border border-red-700 bg-red-900/30 p-3 text-red-300 text-sm">{pairError}</div>
            )}
            {pairLoading && (
              <p className="loading-state" role="status">Loading orders</p>
            )}
            {!pairLoading && (
              <div className="space-y-3">
                <DepthStrip asks={pairAsks} bids={pairBids} ticker={selectedTicker} />
                <p className="text-xs text-gray-500 -mt-1">
                  "Fill form" opens a draft with that price and size - nothing is
                  submitted from the book itself.
                </p>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <PairBookPanel
                    title={`Asks - ${selectedTicker} Sell Orders`}
                    orders={pairAsks}
                    side="ask"
                    ticker={selectedTicker}
                    colorClass="text-red-400"
                    onTake={takeFromBook}
                  />
                  <PairBookPanel
                    title={`Bids - ${selectedTicker} Buy Orders`}
                    orders={pairBids}
                    side="bid"
                    ticker={selectedTicker}
                    colorClass="text-green-400"
                    onTake={takeFromBook}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* ── Buy / Sell ── */}
      <section>
        <button id="place-order" type="button" aria-haspopup="dialog" onClick={() => setPlacing(true)}
          className="min-h-11 rounded-lg bg-mint-700 hover:bg-mint-600 px-4 text-sm font-semibold text-white">Place Order</button>
        {placing && <BuySellPanel
            account={account}
            onClose={() => { setPlacing(false); setBookPrefill(null); }}
            key={selectedTokenId ?? 'manual'}
            selectedTokenId={selectedTokenId}
            ticker={selectedTicker}
            pairAsks={pairAsks}
            pairBids={pairBids}
            mlBalance={mlBalance}
            tokenBalance={tokenBalance}
            pairDecimals={pairDecimalsOverride ?? balanceTokens.find(b => b.tokenId === selectedTokenId)?.decimals ?? 18}
            onCreated={refreshOwn}
            onSubmitting={pending => { submittingRef.current = pending; setSubmitting(pending); }}
            onPairRefresh={() => selectedTokenId && loadPairOrders(selectedTokenId)}
            prefill={bookPrefill}
          />}
      </section>

      </>}

      {/* ── My orders ── */}
      <section>
        <div className="flex items-center justify-between mb-3 gap-3 flex-wrap">
          <h2 className="text-base font-semibold text-gray-200">
            My Orders
            {activeOwn.length > 0 && (
              <span className="ml-2 text-mint-400 font-mono text-sm">{activeOwn.length} active</span>
            )}
          </h2>
          <button
            onClick={refreshOwn}
            className="text-xs text-gray-500 hover:text-gray-300 transition-colors"
          >
            Refresh
          </button>
        </div>

        {ownOrders.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-3 items-center">
            {/* Text search */}
            <input
              type="text"
              value={filterText}
              onChange={e => setFilterText(e.target.value)}
              placeholder="Search by ticker or order ID…"
              className="rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600
                         px-3 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-mint-600 w-56"
            />
            {/* Status filter */}
            <div className="flex rounded-lg overflow-hidden border border-gray-700 text-xs">
              {(['all', 'active', 'concluded', 'frozen'] as const).map(s => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setFilterStatus(s)}
                  className={`px-2.5 py-1.5 font-medium transition-colors capitalize ${
                    filterStatus === s
                      ? 'bg-gray-600 text-gray-100'
                      : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
            {/* Direction filter */}
            <div className="flex rounded-lg overflow-hidden border border-gray-700 text-xs">
              {(['all', 'buy', 'sell'] as const).map(d => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setFilterDir(d)}
                  className={`px-2.5 py-1.5 font-medium transition-colors capitalize ${
                    filterDir === d
                      ? 'bg-gray-600 text-gray-100'
                      : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                  }`}
                >
                  {d}
                </button>
              ))}
            </div>
          </div>
        )}

        {ownOrders.length === 0 ? (
          <p className="text-sm text-gray-500">No orders yet.</p>
        ) : filteredOrders.length === 0 ? (
          <p className="text-sm text-gray-500">No orders match the current filter.</p>
        ) : (
          <div className="space-y-3">
            {filteredOrders.map(o => (
              <MyOrderRow key={`${o.owner.index}:${o.order_id}`} showOwner={context.scope === 'all'} order={o} onAction={refreshOwn} tickerMap={tickerMap} />
            ))}
          </div>
        )}
      </section>

    </div>
  );
}
