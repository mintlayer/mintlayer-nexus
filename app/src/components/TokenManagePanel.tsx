import { createContext, useContext, useState, useEffect, useRef } from 'react';
import { ActionIcon } from './ui/ActionIcon';
import { submitWithToast } from '@/lib/toastStore';
import { watchTx } from '@/lib/txWatcher';
import { CopyButton } from '@/components/CopyButton';
import { TokenIdTooltip } from '@/components/TokenIdTooltip';
import SafeExternalLink from '@/components/SafeExternalLink';
import { rpc } from '@/lib/client-rpc';
import { tokenManage, type TokenManageFailure } from '@/lib/token-manage-client';
import { isValidAmount } from '@/lib/validation';
import { toHexField } from '@/lib/token-utils';
import { TotpField } from '@/components/ui/TotpField';
import { ModalOverlay } from '@/components/ui/ModalOverlay';
import TokenIntelSection from '@/components/TokenIntelSection';

// ── Types ──────────────────────────────────────────────────────────────────────

type FungibleContent = {
  token_id: string;
  token_ticker: { text: string | null; hex: string };
  number_of_decimals: number;
  metadata_uri: { text: string | null; hex: string };
  circulating_supply: { atoms: string };
  total_supply:
    | { type: 'Fixed'; content: { atoms: string } }
    | { type: 'Lockable' }
    | { type: 'Unlimited' };
  is_locked: boolean;
  frozen: { type: 'NotFrozen' } | { type: 'Frozen'; content: { is_unfreezable: boolean } };
  authority: string;
};

interface Props {
  account: number;
  tokenId: string;
  onClose: () => void;
  onRefresh: () => void;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function atomsToDecimal(atoms: string, decimals: number): string {
  if (decimals === 0) return atoms;
  const n = BigInt(atoms);
  const factor = 10n ** BigInt(decimals);
  const whole = n / factor;
  const frac = n % factor;
  return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(decimals, '0').replace(/0+$/, '')}`;
}

function supplyLabel(total_supply: FungibleContent['total_supply']): string {
  if (total_supply.type === 'Fixed') return 'Fixed';
  if (total_supply.type === 'Lockable') return 'Lockable';
  return 'Unlimited';
}

// ── Section wrapper ────────────────────────────────────────────────────────────

const OperationContext = createContext<{
  account: number;
  current: string | null;
  select: (title: string | null) => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
} | null>(null);

// Keep a single action in the existing token dialog. Unmounting the previous
// operation discards its code and draft instead of sharing them across actions.
function Operation({ title, children }: { title: string; children: React.ReactNode }) {
  const { current, select, busy } = useContext(OperationContext)!;
  const open = current === title;
  return (
    <div className="border-b border-gray-800">
      <button type="button" aria-expanded={open} disabled={busy} onClick={() => select(open ? null : title)}
        className="flex w-full items-center justify-between min-h-12 gap-2 text-left text-sm font-medium text-gray-200 hover:text-white">
        {title}<span className={open ? 'rotate-180' : ''}><ActionIcon name="expand" /></span>
      </button>
      {open && <fieldset disabled={busy} className="min-w-0 pb-4">{children}</fieldset>}
    </div>
  );
}

// ── Action row helpers ─────────────────────────────────────────────────────────

type RunState = 'idle' | 'busy' | 'done' | 'error';

function useAction() {
  const [state, setState] = useState<RunState>('idle');
  const [msg, setMsg] = useState('');

  const { account, setBusy } = useContext(OperationContext)!;
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setState('busy');
    setMsg('');
    try {
      await submitWithToast(fn, watchTx);
      setState('done');
      setMsg('Transaction submitted.');
    } catch (err) {
      setState('error');
      const raw = (err as Error).message;
      setMsg(
        raw.includes('Orphan transaction')
          ? 'A pending transaction is blocking this action. Wait for it to confirm, then try again.'
          : raw
      );
    } finally {
      setBusy(false);
    }
  };

  return { account, state, msg, run };
}

// Shared per-section wiring for the TOTP-gated /api/token-manage endpoint:
// holds the 2FA code, clears + refocuses the field when a burned code fails.
function useTotpAction() {
  const [totp, setTotp] = useState('');
  const totpRef = useRef<HTMLInputElement>(null);

  const fail = (r: TokenManageFailure): Error => {
    if (r.code_consumed) {
      setTotp('');
      // Defer so the field re-enables before focus lands on it.
      window.setTimeout(() => totpRef.current?.focus(), 0);
      return new Error(`${r.error} Your code was consumed - wait up to a minute for a fresh one.`);
    }
    return new Error(r.error);
  };

  return { totp, setTotp, totpRef, fail };
}

// ── Mint section ───────────────────────────────────────────────────────────────

function MintSection({ tokenId, decimals, onRefresh }: { tokenId: string; decimals: number; onRefresh: () => void }) {
  const [amount, setAmount] = useState('');
  const [address, setAddress] = useState('');
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();

  useEffect(() => {
    rpc<{ address: string; used: boolean }[]>('address_show', { account, include_change_addresses: false })
      .then(addrs => {
        const first = addrs.find(a => !a.used) ?? addrs[addrs.length - 1];
        if (first) setAddress(first.address);
      })
      .catch(() => {});
  }, [account]);

  return (
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="mint-amount" className="block text-xs text-gray-400 mb-1">Amount</label>
            <input id="mint-amount"
              type="number" min="0" step="any" value={amount}
              onChange={e => setAmount(e.target.value)}
              placeholder="0.00"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="mint-address" className="block text-xs text-gray-400 mb-1">Recipient address</label>
            <input id="mint-address"
              type="text" value={address}
              onChange={e => setAddress(e.target.value)}
              placeholder="mtc1…"
              className={inputCls}
            />
          </div>
        </div>
        {msg && <p className={state === 'error' ? errorCls : successCls} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
        <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
        <button
          disabled={state === 'busy' || !amount || !address || totp.length !== 6}
          onClick={() => run(async () => {
            // Validate against the TOKEN's decimals before the TOTP burn: a
            // daemon rejection here is knowable client-side and would waste
            // the code the way the API's fixed 18-decimal check cannot.
            if (!isValidAmount(amount, decimals)) {
              throw new Error(`Amount must be positive with at most ${decimals} decimals.`);
            }
            const r = await tokenManage('token_mint', { account, token_id: tokenId, address, amount: { decimal: amount }, options: {} }, totp);
            if (!r.ok) throw fail(r);
            setTotp('');
            onRefresh();
            return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
          })}
          className={actionBtn}
        >
          {state === 'busy' ? 'Minting…' : 'Mint'}
        </button>
      </div>
  );
}

// ── Unmint section ─────────────────────────────────────────────────────────────

function UnmintSection({ tokenId, decimals, onRefresh }: { tokenId: string; decimals: number; onRefresh: () => void }) {
  const [amount, setAmount] = useState('');
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();

  return (
      <div className="space-y-3">
        <p className="text-sm text-gray-400">Burn tokens from your balance to reduce the circulating supply.</p>
        <div>
          <label htmlFor="unmint-amount" className="block text-xs text-gray-400 mb-1">Amount to unmint</label>
          <input id="unmint-amount"
            type="number" min="0" step="any" value={amount}
            onChange={e => setAmount(e.target.value)}
            placeholder="0.00"
            className={inputCls}
          />
        </div>
        {msg && <p className={state === 'error' ? errorCls : successCls} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
        <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
        <button
          disabled={state === 'busy' || !amount || totp.length !== 6}
          onClick={() => run(async () => {
            if (!isValidAmount(amount, decimals)) {
              throw new Error(`Amount must be positive with at most ${decimals} decimals.`);
            }
            const r = await tokenManage('token_unmint', { account, token_id: tokenId, amount: { decimal: amount }, options: {} }, totp);
            if (!r.ok) throw fail(r);
            setTotp('');
            onRefresh();
            return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
          })}
          className={actionBtn}
        >
          {state === 'busy' ? 'Unminting…' : 'Unmint'}
        </button>
      </div>
  );
}

// ── Lock supply section ────────────────────────────────────────────────────────

function LockSupplySection({ tokenId, onRefresh }: { tokenId: string; onRefresh: () => void }) {
  const [confirm, setConfirm] = useState('');
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();
  const CONFIRM_PHRASE = 'LOCK';

  return (
    <>
      <div className="rounded-lg border border-red-800 bg-red-900/20 px-4 py-3 mb-4">
        <p className="text-sm font-semibold text-red-400 mb-1">Irreversible action</p>
        <p className="text-xs text-red-300">
          Once locked, the supply is permanently fixed. No more tokens can ever be minted or unminted.
        </p>
      </div>
      <div className="space-y-3">
        <div>
          <label htmlFor="confirm-lock" className="block text-xs text-gray-400 mb-1">
            Type <span className="font-mono text-gray-300">LOCK</span> to confirm
          </label>
          <input id="confirm-lock"
            type="text" value={confirm}
            onChange={e => setConfirm(e.target.value.toUpperCase())}
            placeholder="LOCK"
            className={inputCls}
          />
        </div>
        {msg && <p className={state === 'error' ? errorCls : successCls} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
        <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
        <button
          disabled={state === 'busy' || confirm !== CONFIRM_PHRASE || totp.length !== 6}
          onClick={() => run(async () => {
            const r = await tokenManage('token_lock_supply', { account_index: account, token_id: tokenId, options: {} }, totp);
            if (!r.ok) throw fail(r);
            setTotp('');
            onRefresh();
            return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
          })}
          className="w-full rounded-lg bg-red-800 hover:bg-red-700 disabled:opacity-40 px-4 py-2 text-sm font-semibold text-white transition-colors"
        >
          {state === 'busy' ? 'Locking…' : 'Lock Supply Permanently'}
        </button>
      </div>
    </>
  );
}

// ── Freeze section ─────────────────────────────────────────────────────────────

function FreezeSection({ tokenId, onRefresh }: { tokenId: string; onRefresh: () => void }) {
  const [isUnfreezable, setIsUnfreezable] = useState(true);
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();

  return (
      <div className="space-y-3">
        <p className="text-sm text-gray-400">Freezing prevents transfers and other operations on this token.</p>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox" checked={isUnfreezable}
            onChange={e => setIsUnfreezable(e.target.checked)}
            className="rounded accent-mint-500"
          />
          <span className="text-sm text-gray-300">Allow unfreezing later</span>
        </label>
        <p className="text-xs text-gray-500">
          {isUnfreezable
            ? 'You will be able to unfreeze this token in the future.'
            : 'This freeze will be permanent - the token can never be unfrozen.'}
        </p>
        {msg && <p className={state === 'error' ? errorCls : successCls} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
        <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
        <button
          disabled={state === 'busy' || totp.length !== 6}
          onClick={() => run(async () => {
            const r = await tokenManage('token_freeze', { account, token_id: tokenId, is_unfreezable: isUnfreezable, options: {} }, totp);
            if (!r.ok) throw fail(r);
            setTotp('');
            onRefresh();
            return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
          })}
          className={actionBtn}
        >
          {state === 'busy' ? 'Freezing…' : 'Freeze Token'}
        </button>
      </div>
  );
}

// ── Unfreeze section ───────────────────────────────────────────────────────────

function UnfreezeSection({ tokenId, onRefresh }: { tokenId: string; onRefresh: () => void }) {
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();

  return (
      <div className="space-y-3">
        <p className="text-sm text-gray-400">Allow transfers and other operations on this token again.</p>
      {msg && <p className={`mb-3 ${state === 'error' ? errorCls : successCls}`} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
      <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
      <button
        disabled={state === 'busy' || totp.length !== 6}
        onClick={() => run(async () => {
          const r = await tokenManage('token_unfreeze', { account, token_id: tokenId, options: {} }, totp);
          if (!r.ok) throw fail(r);
          setTotp('');
          onRefresh();
          return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
        })}
        className={actionBtn}
      >
        {state === 'busy' ? 'Unfreezing…' : 'Unfreeze Token'}
      </button>
      </div>
  );
}

// ── Change authority section ───────────────────────────────────────────────────

function ChangeAuthoritySection({ tokenId, currentAuthority, onRefresh }: { tokenId: string; currentAuthority: string; onRefresh: () => void }) {
  const [address, setAddress] = useState('');
  const [confirm, setConfirm] = useState('');
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();
  const CONFIRM_PHRASE = 'TRANSFER';

  return (
    <>
      <p className="text-xs text-gray-500 mb-3">
        Current: <span className="font-mono text-gray-300 break-all">{currentAuthority}</span>
      </p>
      <div className="rounded-lg border border-red-800 bg-red-900/20 px-4 py-3 mb-4">
        <p className="text-sm font-semibold text-red-400 mb-1">Irreversible action</p>
        <p className="text-xs text-red-300">
          The new authority fully controls the token (minting, freezing, lock).
          A typo in the address permanently locks the token away from you.
        </p>
      </div>
      <div className="space-y-3">
        <div>
          <label htmlFor="new-authority" className="block text-xs text-gray-400 mb-1">New authority address</label>
          <input id="new-authority"
            type="text" value={address}
            onChange={e => setAddress(e.target.value)}
            placeholder="mtc1…"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="confirm-transfer" className="block text-xs text-gray-400 mb-1">
            Type <span className="font-mono text-gray-300">TRANSFER</span> to confirm
          </label>
          <input id="confirm-transfer"
            type="text" value={confirm}
            onChange={e => setConfirm(e.target.value.toUpperCase())}
            placeholder="TRANSFER"
            className={inputCls}
          />
        </div>
        {msg && <p className={state === 'error' ? errorCls : successCls} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
        <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
        <button
          disabled={state === 'busy' || !address || confirm !== CONFIRM_PHRASE || totp.length !== 6}
          onClick={() => run(async () => {
            const r = await tokenManage('token_change_authority', { account, token_id: tokenId, address, options: {} }, totp);
            if (!r.ok) throw fail(r);
            setTotp('');
            onRefresh();
            return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
          })}
          className="w-full rounded-lg bg-red-800 hover:bg-red-700 disabled:opacity-40 px-4 py-2 text-sm font-semibold text-white transition-colors"
        >
          {state === 'busy' ? 'Changing…' : 'Change Authority Permanently'}
        </button>
      </div>
    </>
  );
}

// ── Change metadata URI section ────────────────────────────────────────────────

function ChangeMetadataUriSection({ tokenId, currentUri, onRefresh }: { tokenId: string; currentUri: string | null; onRefresh: () => void }) {
  const [uri, setUri] = useState('');
  const { account, state, msg, run } = useAction();
  const { totp, setTotp, totpRef, fail } = useTotpAction();

  return (
      <div className="space-y-3">
      {currentUri && (
        <p className="text-xs text-gray-500 mb-3">
          Current: <SafeExternalLink uri={currentUri} className="text-mint-400 hover:text-mint-300 break-all" />
        </p>
      )}
        <div>
          <label htmlFor="new-uri" className="block text-xs text-gray-400 mb-1">New metadata URI</label>
          <input id="new-uri"
            type="text" value={uri}
            onChange={e => setUri(e.target.value)}
            placeholder="ipfs://… or https://…"
            className={inputCls}
          />
        </div>
        {msg && <p className={state === 'error' ? errorCls : successCls} role={state === 'error' ? 'alert' : 'status'}>{msg}</p>}
        <TotpField value={totp} onChange={setTotp} inputRef={totpRef} disabled={state === 'busy'} />
        <button
          disabled={state === 'busy' || !uri || totp.length !== 6}
          onClick={() => run(async () => {
            const r = await tokenManage('token_change_metadata_uri', { account, token_id: tokenId, metadata_uri: toHexField(uri), options: {} }, totp);
            if (!r.ok) throw fail(r);
            setTotp('');
            onRefresh();
            return (r.result as { tx_id?: string }).tx_id ?? 'submitted';
          })}
          className={actionBtn}
        >
          {state === 'busy' ? 'Updating…' : 'Update URI'}
        </button>
      </div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

export default function TokenManagePanel({ account, tokenId, onClose, onRefresh }: Props) {
  const [info, setInfo] = useState<FungibleContent | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [current, select] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function fetchInfo() {
    try {
      setLoadError(null);
      const results = await rpc<Array<{ type: string; content: FungibleContent } | null>>(
        'node_get_tokens_info', { token_ids: [tokenId] }
      );
      const item = results[0];
      if (!item || item.type !== 'FungibleToken') {
        setLoadError('Not a fungible token or not found.');
        return;
      }
      setInfo(item.content);
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }

  useEffect(() => { fetchInfo(); }, [tokenId]);

  const handleRefresh = () => { fetchInfo(); onRefresh(); };

  const ticker = info?.token_ticker.text ?? tokenId.slice(0, 12) + '…';
  const isFrozen = info?.frozen.type === 'Frozen';
  const isUnfreezable = info?.frozen.type === 'Frozen' && (info.frozen as { type: 'Frozen'; content: { is_unfreezable: boolean } }).content.is_unfreezable;
  const canMint = info && !info.is_locked && !isFrozen && info.total_supply.type !== 'Fixed';
  const canUnmint = info && !info.is_locked && !isFrozen && info.total_supply.type === 'Lockable';
  const canLock = info && !info.is_locked && !isFrozen && info.total_supply.type === 'Lockable';
  const canFreeze = info && !isFrozen;
  const decimals = info?.number_of_decimals ?? 0;

  return (
    <ModalOverlay onClose={onClose} dismissible={!busy} label="Token management" maxWidth="max-w-xl" maxHeight="max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800 shrink-0">
          <div>
            <h2 className="inline-flex items-center gap-1.5 text-base font-semibold text-gray-100">
              Manage {ticker} · Account {account}
              <TokenIdTooltip tokenId={tokenId} />
            </h2>
            <span className="inline-flex items-center gap-1 mt-0.5">
              <code className="text-xs font-mono text-gray-500">{tokenId.slice(0, 20)}…</code>
              <CopyButton value={tokenId} title="Copy token ID" />
            </span>
          </div>
          <button type="button" aria-label="Close" disabled={busy} onClick={onClose} className="grid place-items-center text-gray-400 hover:text-white"><ActionIcon name="close" /></button>
        </div>

        {/* Body */}
        <div className="overflow-y-auto flex-1 px-6 py-4 space-y-4">
          {loadError && (
            <div className="rounded-lg border border-red-700 bg-red-900/30 p-3 text-red-300 text-sm">{loadError}</div>
          )}

          {!info && !loadError && (
            <p className="loading-state" role="status">Loading token details</p>
          )}

          {info && (
            <>
              {/* Token info summary */}
              <div className="rounded-lg bg-gray-800/50 border border-gray-800 px-4 py-3 text-sm space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-gray-500">Supply type</span>
                  <span className="text-gray-200">{supplyLabel(info.total_supply)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Circulating supply</span>
                  <span className="inline-flex items-center gap-1 font-mono text-gray-200">
                    {atomsToDecimal(info.circulating_supply.atoms, decimals)} {ticker}
                    <TokenIdTooltip tokenId={tokenId} align="right" />
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Supply locked</span>
                  <span className={info.is_locked ? 'text-amber-400' : 'text-gray-400'}>{info.is_locked ? 'Yes' : 'No'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Frozen</span>
                  <span className={isFrozen ? 'text-blue-400' : 'text-gray-400'}>{isFrozen ? 'Yes' : 'No'}</span>
                </div>
                {info.metadata_uri.text && (
                  <div className="flex justify-between gap-4">
                    <span className="text-gray-500 shrink-0">Metadata URI</span>
                    <SafeExternalLink uri={info.metadata_uri.text}
                       className="text-mint-400 hover:text-mint-300 text-xs font-mono break-all text-right" />
                  </div>
                )}
              </div>

              {isFrozen && !isUnfreezable && (
                <div className="rounded-lg border border-blue-800 bg-blue-900/20 px-4 py-3 text-blue-300 text-sm">
                  This token is permanently frozen. No operations are possible.
                </div>
              )}

              <OperationContext.Provider value={{ account, current, select, busy, setBusy }}>
              <div>
                {canMint && <Operation title="Mint new tokens"><MintSection tokenId={tokenId} decimals={decimals} onRefresh={handleRefresh} /></Operation>}
                {canUnmint && <Operation title="Unmint tokens"><UnmintSection tokenId={tokenId} decimals={decimals} onRefresh={handleRefresh} /></Operation>}
                {canLock && <Operation title="Lock supply"><LockSupplySection tokenId={tokenId} onRefresh={handleRefresh} /></Operation>}
                {isUnfreezable && <Operation title="Unfreeze token"><UnfreezeSection tokenId={tokenId} onRefresh={handleRefresh} /></Operation>}
              </div>

              <TokenIntelSection tokenId={tokenId} ticker={ticker} />

              {/* Advanced / risky operations */}
              {(!isFrozen || isUnfreezable) && (
                <div className="border border-orange-900/50 rounded-lg overflow-hidden">
                  <button
                    type="button"
                    aria-expanded={showAdvanced} disabled={busy}
                    onClick={() => { select(null); setShowAdvanced(v => !v); }}
                    className="w-full flex items-center justify-between px-4 py-3 bg-orange-950/30 hover:bg-orange-950/50 transition-colors text-left"
                  >
                    <span className="text-xs font-semibold text-orange-400 uppercase tracking-wider">
                      Token permissions and metadata
                    </span>
                    <svg
                      width="14" height="14" viewBox="0 0 24 24" fill="none"
                      stroke="currentColor" strokeWidth="2.5"
                      className={`text-orange-500 transition-transform ${showAdvanced ? 'rotate-180' : ''}`}
                    >
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>

                  {showAdvanced && (
                    <div className="px-4 py-4 space-y-4 bg-orange-950/10">
                      <p className="text-xs text-orange-300/70">
                        These actions affect token governance and are difficult or impossible to reverse.
                      </p>
                      {canFreeze && <Operation title="Freeze token"><FreezeSection tokenId={tokenId} onRefresh={handleRefresh} /></Operation>}
                      <Operation title="Change authority"><ChangeAuthoritySection tokenId={tokenId} currentAuthority={info.authority} onRefresh={handleRefresh} /></Operation>
                      <Operation title="Update metadata URI"><ChangeMetadataUriSection tokenId={tokenId} currentUri={info.metadata_uri.text ?? null} onRefresh={handleRefresh} /></Operation>
                    </div>
                  )}
                </div>
              )}
              </OperationContext.Provider>
            </>
          )}
        </div>

        <div className="px-6 py-4 border-t border-gray-800 shrink-0 flex justify-end">
          <button disabled={busy} onClick={onClose} className="rounded-lg border border-gray-700 px-5 py-2 text-sm text-gray-300 hover:bg-gray-800 transition-colors">
            Close
          </button>
        </div>
    </ModalOverlay>
  );
}

// ── Style constants ────────────────────────────────────────────────────────────

const inputCls = 'w-full rounded-lg bg-gray-800 border border-gray-700 text-gray-100 placeholder:text-gray-600 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';
const actionBtn = 'w-full rounded-lg bg-mint-700 hover:bg-mint-600 disabled:opacity-40 px-4 py-2 text-sm font-semibold text-white transition-colors';
const errorCls = 'text-xs text-red-400';
const successCls = 'text-xs text-green-400';
