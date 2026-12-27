import { useState, useEffect } from 'react';
import { hexToText } from '@/lib/token-utils';
import { CopyButton } from '@/components/CopyButton';
import TokenManagePanel from '@/components/TokenManagePanel';
import { TokenIdTooltip } from '@/components/TokenIdTooltip';
import { rpc } from '@/lib/client-rpc';
import { issuedTokensKey, readIssuedTokens, walletHeaders } from '@/lib/wallet-client';
import { getTokensInfoByIds } from '@/lib/token-info-client';
import { explorerBase as explorerBaseFn } from '@/lib/explorer-base';

// ── Types ──────────────────────────────────────────────────────────────────────

interface StoredToken {
  tokenId: string;
  ticker: string;
  decimals: number;
  issuedAt: number;
  txId?: string;
}

type FungibleContent = {
  token_id: string;
  token_ticker: { text: string | null; hex: string };
  number_of_decimals: number;
  circulating_supply: { atoms: string };
  total_supply:
    | { type: 'Fixed'; content: { atoms: string } }
    | { type: 'Lockable' }
    | { type: 'Unlimited' };
  is_locked: boolean;
  frozen: { type: 'NotFrozen' } | { type: 'Frozen'; content: { is_unfreezable: boolean } };
};

type TokenLiveInfo = { type: 'FungibleToken'; content: FungibleContent } | null;

interface Props {
  account: number;
}

// ── Constants ─────────────────────────────────────────────────────────────────


// ── Helpers ────────────────────────────────────────────────────────────────────

function loadStored(account: number): StoredToken[] {
  try {
    // Array.isArray guards against legacy shapes: JSON.parse('null') and
    // JSON.parse('5') do not throw but are not token lists either. The
    // element filter keeps junk entries from crashing the render below
    // (each card dereferences tokenId) - drop, don't trust.
    const parsed: unknown = JSON.parse(readIssuedTokens(account));
    if (!Array.isArray(parsed)) return [];
    // Token ids are bech32 token addresses from the wallet daemon (mmltk1…,
    // the RPC post-process dehexifies them), not 64-hex - the old hex-only
    // guard dropped every legitimate entry on load. Accept the bech32 shape
    // too; the charset/length cap is junk protection, not validation (the
    // augment rescan re-resolves real ids against the chain).
    return parsed.filter(
      (t): t is StoredToken =>
        typeof t === 'object' && t !== null &&
        typeof (t as StoredToken).tokenId === 'string' &&
        (/^[0-9a-f]{64}$/i.test((t as StoredToken).tokenId) ||
          /^[a-z0-9]{20,120}$/i.test((t as StoredToken).tokenId)),
    );
  } catch {
    return [];
  }
}

function saveStored(account: number, list: StoredToken[]) {
  // Deduplicate by tokenId before persisting
  const seen = new Set<string>();
  const deduped = list.filter(t => !seen.has(t.tokenId) && seen.add(t.tokenId));
  const key = issuedTokensKey(account);
  if (key) localStorage.setItem(key, JSON.stringify(deduped));
}

function atomsToDecimal(atoms: string, decimals: number): string {
  if (decimals === 0) return atoms;
  const n = BigInt(atoms);
  const factor = 10n ** BigInt(decimals);
  const whole = n / factor;
  const frac = n % factor;
  return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(decimals, '0').replace(/0+$/, '')}`;
}

function supplyBadge(info: FungibleContent) {
  const labels: string[] = [];
  if (info.is_locked) labels.push('locked');
  if (info.frozen.type === 'Frozen') labels.push('frozen');
  if (info.total_supply.type === 'Fixed' && info.circulating_supply.atoms === '0') labels.push('not minted');
  return labels;
}

// ── Main component ─────────────────────────────────────────────────────────────

export default function IssuedTokensPanel({ account }: Props) {
  const [stored, setStored] = useState<StoredToken[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const [liveInfos, setLiveInfos] = useState<Map<string, TokenLiveInfo>>(new Map());
  const [loading, setLoading] = useState(true);
  const [manageTokenId, setManageTokenId] = useState<string | null>(null);
  const [failedTokenIds, setFailedTokenIds] = useState<Set<string>>(new Set());

  const explorerBase = explorerBaseFn();

  async function fetchLiveInfos(ids: string[]): Promise<Map<string, TokenLiveInfo>> {
    if (ids.length === 0) return new Map();
    // getTokensInfoByIds chunks the RPC and aligns answers by their own
    // content.token_id - node_get_tokens_info does NOT preserve input
    // order, so zipping by index attributed metadata to the wrong tokens.
    const infoMap = await getTokensInfoByIds(ids);
    const map = new Map<string, TokenLiveInfo>();
    infoMap.forEach((info, id) => {
      map.set(id, info !== null && info.type === 'FungibleToken' ? info : null);
    });
    return map;
  }

  async function checkFailedTxs(tokens: StoredToken[], map: Map<string, TokenLiveInfo>) {
    // Grace window: a tx that confirmed between the info fetch and the
    // pending-list check is absent from both (confirmation removes it from
    // pending before the token index catches up), which used to flash a
    // false "tx failed" badge. Fresh issuances are never marked failed.
    const FAILURE_GRACE_MS = 10 * 60 * 1000;
    const pendingWithTx = tokens.filter(
      t => map.get(t.tokenId) === null && t.txId && Date.now() - t.issuedAt > FAILURE_GRACE_MS,
    );
    if (pendingWithTx.length === 0) return;
    try {
      const pendingTxIds = await rpc<string[]>('transaction_list_pending', { account });
      const pendingSet = new Set(pendingTxIds);
      const failed = pendingWithTx.filter(t => !pendingSet.has(t.txId!));
      if (failed.length > 0) {
        setFailedTokenIds(prev => {
          const next = new Set(prev);
          failed.forEach(t => next.add(t.tokenId));
          return next;
        });
      }
    } catch { /* ignore - best effort */ }
  }

  async function loadLiveInfos(tokens: StoredToken[]) {
    if (tokens.length === 0) { setLoading(false); return; }
    try {
      const map = await fetchLiveInfos(tokens.map(t => t.tokenId));
      setLiveInfos(map);
      // A token that now resolves live was a false "tx failed" marking
      // (node/index lag): clear the badge instead of showing a red failure
      // on a row with live supply and a Manage button forever.
      setFailedTokenIds(prev => {
        const next = new Set(prev);
        let changed = false;
        for (const [id, info] of map) {
          if (info !== null && next.delete(id)) changed = true;
        }
        return changed ? next : prev;
      });
      // NOTE: deliberately no auto-sweep of "unknown" tokens here. A null
      // lookup means the node hasn't indexed the issuance yet (or is lagging),
      // not that the token is gone - deleting the row destroyed the user's
      // only local record. Failed issuances are flagged by checkFailedTxs and
      // stay removable via the row's Remove button.
      await checkFailedTxs(tokens, map);
    } catch {
      // silently fail - we still show stored data
    } finally {
      setLoading(false);
    }
  }

  function removeToken(tokenId: string) {
    const updated = stored.filter(t => t.tokenId !== tokenId);
    saveStored(account, updated);
    setStored(updated);
    setLiveInfos(prev => { const next = new Map(prev); next.delete(tokenId); return next; });
    setFailedTokenIds(prev => { const next = new Set(prev); next.delete(tokenId); return next; });
  }

  /** Scan the indexer for tokens where any of our wallet addresses is authority. */
  async function augmentFromIndexer(current: StoredToken[]) {
    try {
      // Check indexer is up first
      const statusRes = await fetch('/api/indexer-status');
      const status = await statusRes.json() as { up: boolean };
      if (!status.up) return;

      // Get all wallet addresses (receive + change - authority could be either)
      const addresses = await rpc<{ address: string }[]>(
        'address_show', { account, include_change_addresses: true }
      );
      if (addresses.length === 0) return;

      const res = await fetch('/api/token-authority', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ addresses: addresses.map(a => a.address) }),
      });
      const data = await res.json() as { ok: boolean; result?: string[]; error?: string };
      if (!data.ok || !data.result) return;

      const knownIds = new Set(current.map(t => t.tokenId));
      const newIds = data.result.filter(id => !knownIds.has(id));
      if (newIds.length === 0) return;

      // Fetch info for newly discovered tokens so we can persist ticker/decimals
      const infoMap = await fetchLiveInfos(newIds);
      const newEntries: StoredToken[] = newIds.map(id => {
        const info = infoMap.get(id);
        const ticker = info?.type === 'FungibleToken' ? (hexToText(info.content.token_ticker) ?? '???') : '???';
        const decimals = info?.type === 'FungibleToken' ? info.content.number_of_decimals : 0;
        return { tokenId: id, ticker, decimals, issuedAt: Date.now() };
      });

      // Merge functionally off the latest state (mirrors augmentFromWallet):
      // a wallet scan that resolved while the indexer fetch was in flight
      // must not be dropped by a stale-snapshot overwrite.
      setStored(prev => {
        const prevIds = new Set(prev.map(t => t.tokenId));
        const merged = [...prev, ...newEntries.filter(e => !prevIds.has(e.tokenId))];
        saveStored(account, merged);
        return merged;
      });
      setLiveInfos(prev => {
        const next = new Map(prev);
        infoMap.forEach((v, k) => next.set(k, v));
        return next;
      });
    } catch {
      // Indexer augmentation is best-effort - don't surface errors
    }
  }

  /**
   * Scan the wallet's UTXO set for IssueFungibleToken outputs.
   * Works without the indexer - falls back to this when the indexer is not running.
   */
  async function augmentFromWallet(current: StoredToken[]) {
    try {
      const res = await fetch('/api/scan-issued-tokens', { headers: walletHeaders(account) });
      const data = await res.json() as {
        ok: boolean;
        error?: string;
        fungible?: Array<{ tokenId: string; ticker: string; decimals: number }>;
      };
      if (!data.ok) {
        // The scan failing is not the same as having no tokens - without
        // this state a broken wallet renders as an empty ("clean") list.
        setScanError(data.error ?? 'The wallet scan failed.');
        return;
      }
      setScanError(null);
      if (!data.fungible || data.fungible.length === 0) return;

      // Use current to filter what's already known at call time
      const knownIds = new Set(current.map(t => t.tokenId));
      const newEntries: StoredToken[] = data.fungible
        .filter(t => !knownIds.has(t.tokenId))
        .map(t => ({ tokenId: t.tokenId, ticker: t.ticker, decimals: t.decimals, issuedAt: Date.now() }));

      if (newEntries.length === 0) return;

      const infoMap = await fetchLiveInfos(newEntries.map(t => t.tokenId));

      // Use functional updater to merge with whatever state is current (avoids races with augmentFromIndexer)
      setStored(prev => {
        const existingIds = new Set(prev.map(t => t.tokenId));
        const addable = newEntries.filter(t => !existingIds.has(t.tokenId));
        if (addable.length === 0) return prev;
        const merged = [...prev, ...addable];
        saveStored(account, merged);
        return merged;
      });
      setLiveInfos(prev => {
        const next = new Map(prev);
        infoMap.forEach((v, k) => next.set(k, v));
        return next;
      });
    } catch {
      // UTXO augmentation is best-effort - don't surface errors
    }
  }

  useEffect(() => {
    const list = loadStored(account);
    setStored(list);
    loadLiveInfos(list);
    augmentFromIndexer(list);
    augmentFromWallet(list);

    const es = new EventSource('/api/block-stream');
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data as string) as { type: string };
        if (msg.type === 'NewBlock') {
          setLiveInfos(current => {
            const hasPending = [...current.values()].some(v => v === null);
            if (hasPending) loadLiveInfos(loadStored(account));
            return current;
          });
        }
      } catch { /* ignore */ }
    };

    const resyncInterval = setInterval(() => {
      const list = loadStored(account);
      loadLiveInfos(list);
      augmentFromWallet(list);
    }, 2 * 60 * 1000);

    return () => { es.close(); clearInterval(resyncInterval); };
  }, []);

  function refresh() {
    loadLiveInfos(stored);
  }

  if (loading) {
    return <p className="loading-state" role="status">Loading tokens</p>;
  }

  if (stored.length === 0) {
    if (scanError) {
      return (
        <div className="rounded-lg border border-amber-800 bg-amber-900/20 px-4 py-3 text-sm text-amber-300">
          <p>Could not scan the wallet for your tokens: {scanError}</p>
          <button onClick={() => { setScanError(null); augmentFromWallet(loadStored(account)); }}
            className="mt-2 rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 px-3 py-1 text-xs font-medium text-gray-200">
            Retry
          </button>
        </div>
      );
    }
    return (
      <p className="text-sm text-gray-500">
        This account does not manage any tokens yet.
      </p>
    );
  }

  return (
    <>
      <div className="rounded-xl border border-gray-800 overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-800 bg-gray-900/60 text-left text-xs text-gray-500 uppercase tracking-wider">
              <th className="px-4 py-3">Token</th>
              <th className="px-4 py-3">Token ID</th>
              <th className="px-4 py-3 text-right">Circulating</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/60">
            {stored.map(token => {
              const live = liveInfos.get(token.tokenId);
              const content = live?.type === 'FungibleToken' ? live.content : null;
              const ticker = content?.token_ticker.text ?? token.ticker;
              const decimals = content?.number_of_decimals ?? token.decimals;
              const circulating = content ? atomsToDecimal(content.circulating_supply.atoms, decimals) : '-';
              const badges = content ? supplyBadge(content) : [];
              const supplyType = content?.total_supply.type ?? '-';
              const isPending = live === null;
              const isFailed = failedTokenIds.has(token.tokenId);

              return (
                <tr key={token.tokenId} className="bg-gray-900 hover:bg-gray-800/60 transition-colors">
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-gray-200">{ticker}</span>
                      <TokenIdTooltip tokenId={token.tokenId} />
                      <span className="text-xs text-gray-600">{supplyType}</span>
                      {badges.map(b => (
                        <span key={b} className={`text-xs rounded px-1.5 py-0.5 border ${
                          b === 'frozen'     ? 'bg-blue-900/40 text-blue-300 border-blue-800' :
                          b === 'locked'     ? 'bg-amber-900/40 text-amber-300 border-amber-800' :
                          'bg-gray-800 text-gray-400 border-gray-700'
                        }`}>
                          {b}
                        </span>
                      ))}
                      {isPending && !isFailed && (
                        <span className="text-xs rounded px-1.5 py-0.5 border bg-yellow-900/40 text-yellow-300 border-yellow-800">
                          pending
                        </span>
                      )}
                      {isFailed && (
                        <span className="text-xs rounded px-1.5 py-0.5 border bg-red-900/40 text-red-300 border-red-800">
                          tx failed
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center gap-1">
                      {explorerBase ? (
                        <a href={`${explorerBase}/token/${token.tokenId}`} target="_blank" rel="noopener"
                           className="font-mono text-xs text-mint-400 hover:text-mint-300 transition-colors">
                          {token.tokenId.slice(0, 16)}…
                        </a>
                      ) : (
                        <span className="font-mono text-xs">{token.tokenId.slice(0, 16)}…</span>
                      )}
                      <CopyButton value={token.tokenId} title="Copy token ID" />
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-gray-200 text-xs">
                    {circulating}
                    {circulating !== '-' && (
                      <span className="inline-flex items-center gap-1 ml-1">
                        <span className="text-gray-500">{ticker}</span>
                        <TokenIdTooltip tokenId={token.tokenId} align="right" />
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {isPending ? (
                      <button
                        onClick={() => removeToken(token.tokenId)}
                        className={`rounded-lg border px-3 py-1 text-xs font-semibold transition-colors ${
                          isFailed
                            ? 'border-red-800 text-red-400 hover:bg-red-900/30'
                            : 'border-gray-700 text-gray-400 hover:bg-gray-800/50'
                        }`}
                      >
                        Remove
                      </button>
                    ) : (
                      <button
                        onClick={() => setManageTokenId(token.tokenId)}
                        className="rounded-lg border bg-mint-700/30 hover:bg-mint-700/60 border-mint-800 text-mint-300 px-3 py-1 text-xs font-semibold transition-colors"
                      >
                        Manage
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>


      {manageTokenId && (
        <TokenManagePanel
          account={account}
          tokenId={manageTokenId}
          onClose={() => setManageTokenId(null)}
          onRefresh={refresh}
        />
      )}
    </>
  );
}
