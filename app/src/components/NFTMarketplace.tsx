"use client";

import { useState, useEffect } from "react";
import { hexToText } from "@/lib/token-utils";
import { nftImageUri as resolveUri } from "@/lib/safe-uri";
import type { TokenCurrency, OrderInfo } from "@/lib/wallet-rpc";
import { rpc } from '@/lib/client-rpc';
import type { AccountContext, WalletAccount } from '@/lib/accounts';
import { loadOwnOrders, tradingAccountLabel } from './tradingOrders';
import { isValidAmount } from '@/lib/validation';
import { AuthenticatedActionDialog } from '@/components/ui/AuthenticatedActionDialog';
import { submitStakeTrade } from '@/lib/staking-client';

// ── Types ─────────────────────────────────────────────────────────────────────

interface OwnedNFT {
  tokenId: string;
  name: string;
  ticker: string;
  iconUri: string | null;
}

// Raw shape returned by order_list_all_active (flat, no existing_order_data wrapper)
interface ActiveOrderRaw {
  order_id: string;
  initially_asked: TokenCurrency;
  initially_given: TokenCurrency;
  ask_balance: { atoms: string; decimal: string };
  give_balance: { atoms: string; decimal: string };
  is_own: boolean;
  is_marked_as_concluded_in_wallet: boolean;
  is_marked_as_frozen_in_wallet: boolean;
  existing_order_data: {
    ask_balance: { atoms: string; decimal: string };
    give_balance: { atoms: string; decimal: string };
    creation_timestamp: { timestamp: number };
    is_frozen: boolean;
  } | null;
}

interface NFTListing {
  account: WalletAccount;
  orderId: string;
  nftId: string;
  name: string;
  ticker: string;
  iconUri: string | null; // already resolved to HTTP URL
  priceML: string;        // decimal string
  isOwn: boolean;
  frozen: boolean;        // frozen orders cannot be cancelled daemon-side
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function friendlyError(err: unknown): string {
  const raw = (err as Error)?.message ?? String(err);
  const lower = raw.toLowerCase();
  if (lower.includes("not enough funds") || lower.includes("coin selection error")) {
    return "Insufficient funds to cover this transaction including fees.";
  }
  if (lower.includes("no wallet") || lower.includes("wallet not open")) {
    window.location.href = "/";
    return "";
  }
  if (lower.includes("cannot reach") || lower.includes("network") || lower.includes("fetch")) {
    return "Could not reach the wallet daemon. Check that all services are running.";
  }
  if (lower.includes("broadcast") || lower.includes("rejected")) {
    return "Transaction was rejected by the network. Please try again.";
  }
  if (lower.includes("locked") || lower.includes("private key")) {
    return "Wallet is locked. Unlock your private keys first.";
  }
  return raw
    .replace(/^wallet controller error:\s*/i, "")
    .replace(/^wallet error:\s*/i, "");
}

// ── Sell modal ────────────────────────────────────────────────────────────────

function SellNFTModal({
  account,
  nft,
  onClose,
  onDone,
}: {
  account: WalletAccount;
  nft: OwnedNFT;
  onClose: () => void;
  onDone: () => void;
}) {
  const resolvedIcon = resolveUri(nft.iconUri);
  const [iconErrored, setIconErrored] = useState(false);

  async function list(fields: FormData, code: string) {
    const decimal = String(fields.get('price')).trim();
    if (!isValidAmount(decimal, 11)) throw new Error('Enter a positive ML price with up to 11 decimal places.');
    const { address } = await rpc<{ address: string }>('address_new', { account: account.index });
    const result = await submitStakeTrade({
      action: 'order_create',
      params: {
        account: account.index,
        give: { type: 'Token', content: { id: nft.tokenId, amount: { atoms: '1' } } },
        ask: { type: 'Coin', content: { amount: { decimal } } },
        conclude_address: address, options: {},
      },
    }, code);
    if (!result.ok) return { ...result, error: friendlyError(new Error(result.error)) };
    onDone();
    return result;
  }

  return (
    <AuthenticatedActionDialog title="List NFT for Sale" onClose={onClose} onSubmit={list}>

        <p className="break-all text-sm text-gray-300"><bdi>{tradingAccountLabel(account)}</bdi></p>
        {/* NFT preview */}
        <div className="flex gap-4 items-center">
          <div className="w-20 h-20 shrink-0 rounded-xl overflow-hidden bg-gray-800 border border-gray-700 flex items-center justify-center">
            {resolvedIcon && !iconErrored ? (
              <img
                src={resolvedIcon}
                alt={nft.name}
                onError={() => setIconErrored(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <span className="text-3xl text-gray-600 select-none">?</span>
            )}
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-100 truncate">{nft.name}</p>
            {nft.ticker && (
              <span className="inline-block rounded bg-gray-800 border border-gray-700 px-1.5 py-0.5 text-xs font-mono text-gray-400 mt-0.5">
                {nft.ticker}
              </span>
            )}
            <p className="text-xs text-gray-400 font-mono mt-1 break-all">{nft.tokenId}</p>
          </div>
        </div>

        <label className="block text-sm text-gray-300">Price (ML)
          <input name="price" inputMode="decimal" required placeholder="e.g. 100"
            className="mt-1 w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 px-3 py-2 text-sm font-mono focus:ring-2 focus:ring-mint-600" />
        </label>
    </AuthenticatedActionDialog>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function NFTImage({ uri, name }: { uri: string | null; name: string }) {
  const [errored, setErrored] = useState(false);
  if (!uri || errored) {
    return (
      <div className="w-full aspect-square rounded-lg bg-gray-800 border border-gray-700 flex items-center justify-center">
        <span className="text-4xl text-gray-600 select-none">?</span>
      </div>
    );
  }
  return (
    <img
      src={uri}
      alt={name}
      onError={() => setErrored(true)}
      className="w-full aspect-square object-cover rounded-lg bg-gray-800 border border-gray-700"
    />
  );
}

function NFTCard({
  listing,
  showBuy,
  showCancel,
  showOwner = false,
  onAction,
}: {
  listing: NFTListing;
  showBuy: boolean;
  showCancel: boolean;
  showOwner?: boolean;
  onAction: () => void;
}) {
  const [open, setOpen] = useState(false);
  const label = showBuy ? `Buy for ${listing.priceML} ML` : 'Cancel listing';
  return (
    <div className="rounded-xl bg-gray-900 border border-gray-800 p-4 flex flex-col gap-3">
      {showOwner && <p className="break-all text-sm text-gray-300"><bdi>{tradingAccountLabel(listing.account)}</bdi></p>}
      <NFTImage uri={listing.iconUri} name={listing.name} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap mb-1">
          <span className="text-sm font-semibold text-gray-100 truncate">{listing.name}</span>
          {listing.ticker && (
            <span className="rounded bg-gray-800 border border-gray-700 px-1.5 py-0.5 text-xs font-mono text-gray-400">
              {listing.ticker}
            </span>
          )}
        </div>
        <p className="text-xs text-gray-500 font-mono truncate">{listing.nftId.slice(0, 16)}…</p>
      </div>
      <div className="text-sm font-semibold text-mint-400">{listing.priceML} ML</div>
      {listing.frozen && (
        <span className="rounded border border-amber-800 bg-amber-900/20 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-amber-300 self-start">
          Frozen - cancel unavailable
        </span>
      )}
      {!listing.frozen && (showBuy || showCancel) && (
        <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}
          className={`w-full min-h-11 rounded-lg px-3 text-sm font-semibold ${showBuy ? 'bg-mint-700 text-white hover:bg-mint-600' : 'border border-red-800 text-red-300 hover:bg-red-900/40'}`}>
          {label}
        </button>
      )}
      {open && (
        <AuthenticatedActionDialog title={label} destructive={!showBuy} onClose={() => setOpen(false)}
          onSubmit={async (_, code) => {
            if (listing.frozen || (!showBuy && !showCancel)) throw new Error('This listing is no longer available.');
            const result = await submitStakeTrade(showBuy ? {
              action: 'order_fill',
              params: { account: listing.account.index, order_id: listing.orderId, fill_amount_in_ask_currency: { decimal: listing.priceML }, output_address: null, options: {} },
            } : { action: 'order_conclude', params: { account: listing.account.index, order_id: listing.orderId } }, code);
            if (!result.ok) return { ...result, error: friendlyError(new Error(result.error)) };
            onAction();
            return result;
          }}>
          <p className="break-all text-sm text-gray-300"><bdi>{tradingAccountLabel(listing.account)}</bdi></p>
          <p className="text-sm text-gray-200 break-words">{listing.name} · {listing.priceML} ML</p>
          <p className="text-xs text-gray-300 break-all">NFT ID: {listing.nftId}</p>
          <p className="text-xs text-gray-300 break-all">Order ID: {listing.orderId}</p>
          {!showBuy && <p className="text-sm text-amber-300">Cancelling settles the remaining listing balance to your wallet.</p>}
        </AuthenticatedActionDialog>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function NFTMarketplace({
  context,
  ownedNFTs,
  initialNFTId = null,
}: {
  context: AccountContext;
  ownedNFTs: OwnedNFT[];
  initialNFTId?: string | null;
}) {
  const account = context.scope === 'all' ? null : context.accounts[context.scope];
  const [tab, setTab] = useState<"browse" | "sell">(!account || initialNFTId ? "sell" : "browse");

  // Browse state
  const [listings, setListings] = useState<NFTListing[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);

  // Sell modal state
  const [sellModalNFT, setSellModalNFT] = useState<OwnedNFT | null>(null);

  // My listings state
  const [myListings, setMyListings] = useState<NFTListing[]>([]);
  const [myListingsLoading, setMyListingsLoading] = useState(false);
  const [myListingsError, setMyListingsError] = useState<string | null>(null);


  useEffect(() => { loadListings(); }, []);
  useEffect(() => { if (tab === "sell") loadMyListings(); }, [tab]);
  // Pre-open sell modal when arriving from /balances Sell button
  useEffect(() => {
    if (!account || !initialNFTId) return;
    const nft = ownedNFTs.find(n => n.tokenId === initialNFTId);
    if (nft) setSellModalNFT(nft);
  }, []);

  // ── Data loaders ────────────────────────────────────────────────────────────

  async function loadListings() {
    if (!account) return;
    setBrowseLoading(true);
    setBrowseError(null);
    try {
      const raw = await rpc<ActiveOrderRaw[]>("order_list_all_active", {
        account: account.index,
        ask_currency: { type: "Coin" },
        give_currency: null,
      });

      // Filter: give=Token with give_balance of exactly 1 atom (NFT, fully unfilled)
      const nftCandidates = raw.filter(
        o =>
          o.initially_given.type === "Token" &&
          o.initially_given.content.amount.atoms === "1" &&
          o.give_balance.atoms === "1",
      );

      if (nftCandidates.length === 0) {
        setListings([]);
        return;
      }

      const uniqueIds = [
        ...new Set(
          nftCandidates.map(
            o => (o.initially_given as { type: "Token"; content: { id: string } }).content.id,
          ),
        ),
      ];

      // Resolve metadata one-at-a-time to avoid ordering issues. Ids that
      // positively resolve as FUNGIBLE are dropped below: the atoms==1
      // heuristic alone also catches whole units of 0-decimal tokens, and
      // rendering those as NFT cards misrepresents the order. Only ids with
      // NO info at all keep the unknown-collection fallback.
      const metaMap = new Map<string, { name: string; ticker: string; iconUri: string | null }>();
      const fungibleIds = new Set<string>();
      await Promise.all(
        uniqueIds.map(async id => {
          try {
            const [info] = await rpc<[{ type: string; content: { metadata?: { name?: { text: string | null; hex: string }; ticker?: { text: string | null; hex: string }; icon_uri?: { text: string | null; hex: string } | null } } } | null]>(
              "node_get_tokens_info",
              { token_ids: [id] },
            );
            if (info?.type === "FungibleToken") {
              fungibleIds.add(id);
              return;
            }
            if (info?.type === "NonFungibleToken") {
              const meta = info.content.metadata!;
              metaMap.set(id, {
                name:    hexToText(meta.name)    || id.slice(0, 8) + "…",
                ticker:  hexToText(meta.ticker)  || "",
                iconUri: resolveUri(meta.icon_uri ? (hexToText(meta.icon_uri) ?? null) : null),
              });
            }
          } catch {
            // skip unresolvable token
          }
        }),
      );

      const enriched: NFTListing[] = nftCandidates
        .filter(o => {
          const id = (o.initially_given as { type: "Token"; content: { id: string } }).content.id;
          return !fungibleIds.has(id);
        })
        .map(o => {
          const id = (o.initially_given as { type: "Token"; content: { id: string } }).content.id;
          // Listings with unresolvable metadata stay visible to buyers
          // (same fallback as the own-listings side) - filtering them out
          // hid live offers behind an RPC glitch.
          const meta = metaMap.get(id) ?? { name: "unknown collection", ticker: "", iconUri: null };
          return {
            account,
            orderId: o.order_id,
            nftId: id,
            name: meta.name,
            ticker: meta.ticker,
            iconUri: meta.iconUri,
            priceML: o.ask_balance.decimal,
            isOwn: o.is_own,
            frozen: !!(o.existing_order_data?.is_frozen || o.is_marked_as_frozen_in_wallet),
          };
        });

      setListings(enriched);
    } catch (err) {
      setBrowseError(friendlyError(err));
    } finally {
      setBrowseLoading(false);
    }
  }

  async function loadMyListings() {
    setMyListingsLoading(true);
    setMyListingsError(null);
    try {
      const raw = await loadOwnOrders(context, account => rpc<OrderInfo[]>("order_list_own", { account }));

      const nftSells = raw.filter(
        o =>
          o.initially_given.type === "Token" &&
          o.initially_given.content.amount.atoms === "1" &&
          !o.is_marked_as_concluded_in_wallet &&
          o.existing_order_data !== null,
      );

      const uniqueIds = [
        ...new Set(
          nftSells.map(
            o => (o.initially_given as { type: "Token"; content: { id: string } }).content.id,
          ),
        ),
      ];

      const metaMap = new Map<string, { name: string; ticker: string; iconUri: string | null }>();
      await Promise.all(
        uniqueIds.map(async id => {
          try {
            const [info] = await rpc<[{ type: string; content: { metadata?: { name?: { text: string | null; hex: string }; ticker?: { text: string | null; hex: string }; icon_uri?: { text: string | null; hex: string } | null } } } | null]>(
              "node_get_tokens_info",
              { token_ids: [id] },
            );
            if (info?.type === "NonFungibleToken") {
              const meta = info.content.metadata!;
              metaMap.set(id, {
                name:    hexToText(meta.name)    || id.slice(0, 8) + "…",
                ticker:  hexToText(meta.ticker)  || "",
                iconUri: resolveUri(meta.icon_uri ? (hexToText(meta.icon_uri) ?? null) : null),
              });
            }
          } catch {
            // skip
          }
        }),
      );

      const enriched: NFTListing[] = nftSells
        .map(o => {
          const id = (o.initially_given as { type: "Token"; content: { id: string } }).content.id;
          // Own listings must survive unresolvable metadata (RPC glitch, unknown
          // collection) - dropping them hides the only Cancel affordance.
          const meta = metaMap.get(id) ?? { name: id.slice(0, 8) + "…", ticker: "", iconUri: null };
          const data = o.existing_order_data!;
          return {
            account: o.owner,
            orderId: o.order_id,
            nftId: id,
            name: meta.name,
            ticker: meta.ticker,
            iconUri: meta.iconUri,
            priceML: data.ask_balance.decimal,
            isOwn: true,
            frozen: !!(data.is_frozen || o.is_marked_as_frozen_in_wallet),
          };
        });

      setMyListings(enriched);
    } catch (err) {
      // The cancel affordance lives here - a silent empty list would hide
      // the user's own open orders behind an unrelated RPC hiccup.
      setMyListingsError(friendlyError(err));
    } finally {
      setMyListingsLoading(false);
    }
  }

  // ── Derived ─────────────────────────────────────────────────────────────────

  const tabBtnCls = (active: boolean) =>
    `px-5 py-2 text-sm font-medium rounded-lg transition-colors ${
      active
        ? "bg-gray-800 text-gray-100"
        : "text-gray-500 hover:text-gray-300"
    }`;

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <div>
      {/* Inner tab bar */}
      {account && <div className="flex gap-1 mb-6 border-b border-gray-800 pb-3">
        <button className={tabBtnCls(tab === "browse")} onClick={() => setTab("browse")}>
          Browse &amp; Buy
        </button>
        <button className={tabBtnCls(tab === "sell")} onClick={() => setTab("sell")}>
          Sell Your NFT
        </button>
      </div>}

      {/* ── Browse tab ─────────────────────────────────────────────────────── */}
      {tab === "browse" && (
        <div>
          <div className="flex items-center justify-between mb-4">
            <p className="text-sm text-gray-500">NFTs currently listed for sale</p>
            <button
              onClick={loadListings}
              disabled={browseLoading}
              className="rounded-lg border border-gray-700 bg-gray-800 hover:bg-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors disabled:opacity-50"
            >
              {browseLoading ? "Loading…" : "Refresh"}
            </button>
          </div>

          {browseError && (
            <div className="rounded-lg border border-red-700 bg-red-900/30 p-4 mb-4 text-red-300 text-sm">
              {browseError}
            </div>
          )}

          {browseLoading && listings.length === 0 && (
            <p className="loading-state" role="status">Loading listings</p>
          )}

          {!browseLoading && listings.length === 0 && !browseError && (
            <div className="py-16 text-center text-gray-600 text-sm">
              No NFT listings yet. Be the first to list one!
            </div>
          )}

          {listings.length > 0 && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                {listings.map(listing => (
                  <NFTCard
                    key={listing.orderId}
                    listing={listing}
                    showBuy={!listing.isOwn}
                    showCancel={false}
                    onAction={loadListings}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Sell modal ─────────────────────────────────────────────────────── */}
      {account && sellModalNFT && (
        <SellNFTModal
          account={account}
          nft={sellModalNFT}
          onClose={() => setSellModalNFT(null)}
          onDone={async () => {
            setSellModalNFT(null);
            await loadMyListings();
          }}
        />
      )}

      {/* ── Sell tab ───────────────────────────────────────────────────────── */}
      {tab === "sell" && (
        <div className="space-y-8">

          {/* NFT picker */}
          {account && <div>
            <h2 className="text-base font-semibold text-gray-100 mb-4">List an NFT for Sale</h2>

            {ownedNFTs.length === 0 ? (
              <p className="text-sm text-gray-500">You don't own any NFTs yet.</p>
            ) : (
              <div>
                <p className="text-xs text-gray-500 mb-3 font-medium uppercase tracking-wide">
                  Click an NFT to set a price and list it
                </p>
                <div className="grid grid-cols-3 gap-3">
                  {ownedNFTs.map(nft => (
                    <button
                      key={nft.tokenId}
                      type="button"
                      onClick={() => setSellModalNFT(nft)}
                      className="rounded-xl p-3 flex flex-col gap-2 text-left border-2 border-gray-700 bg-gray-900 hover:border-mint-600 hover:bg-gray-800 transition-all"
                    >
                      <NFTImage uri={resolveUri(nft.iconUri)} name={nft.name} />
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-gray-100 truncate">{nft.name}</p>
                        {nft.ticker && (
                          <p className="text-xs font-mono text-gray-500 truncate">{nft.ticker}</p>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>}

          {/* My active listings */}
          <div>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold text-gray-100">My Active Listings</h2>
              <button
                onClick={loadMyListings}
                disabled={myListingsLoading}
                className="rounded-lg border border-gray-700 bg-gray-800 hover:bg-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors disabled:opacity-50"
              >
                {myListingsLoading ? "Loading…" : "Refresh"}
              </button>
            </div>

            {myListingsLoading && myListings.length === 0 && (
              <p className="loading-state" role="status">Loading your listings</p>
            )}

            {myListingsError && (
              <div className="rounded-lg border border-amber-700/50 bg-amber-900/20 px-4 py-3 text-sm text-amber-300">
                Could not load your listings: {myListingsError}
              </div>
            )}

            {!myListingsLoading && !myListingsError && myListings.length === 0 && (
              <div className="py-8 text-center text-gray-600 text-sm">
                No active NFT listings.
              </div>
            )}

            {myListings.length > 0 && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                  {myListings.map(listing => (
                    <NFTCard
                      key={`${listing.account.index}:${listing.orderId}`}
                      showOwner={context.scope === 'all'}
                      listing={listing}
                      showBuy={false}
                      showCancel={true}
                      onAction={loadMyListings}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
