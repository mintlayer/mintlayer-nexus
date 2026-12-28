"use client";

import { useEffect, useRef, useState } from 'react';
import type { AccountContext, WalletAccount } from '@/lib/accounts';
import StakingAccount, { accountTitle, sourceAccount } from './StakingAccount';
import { toastStore } from '@/lib/toastStore';
import { freshAddress, submitStakeTrade } from '@/lib/staking-client';
import { isValidAmount } from '@/lib/validation';
import { AuthenticatedActionDialog } from '@/components/ui/AuthenticatedActionDialog';

const inputClass = 'mt-1 block w-full min-h-11 rounded-lg bg-gray-800 border border-gray-700 text-gray-100 px-3 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';

export function CreatePoolModal({ context }: { context: AccountContext }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState('');
  const [notice, setNotice] = useState('');
  const [source, setSource] = useState(context.scope);
  const [address, setAddress] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState('');
  const lookup = useRef(0);

  function replaceAddress(value: string) {
    lookup.current++;
    setLookingUp(false);
    setLookupError('');
    setAddress(value);
  }

  async function pickAddress() {
    if (source === 'all' || lookingUp) return;
    const request = ++lookup.current;
    setLookingUp(true);
    setLookupError('');
    try {
      const value = await freshAddress(source);
      if (!value?.trim()) throw new Error();
      if (lookup.current === request) setAddress(value);
    } catch {
      if (lookup.current === request) setLookupError('Could not get an address. Check the selected account or enter an address manually.');
    } finally {
      if (lookup.current === request) setLookingUp(false);
    }
  }

  useEffect(() => {
    if (!pending) return;
    const update = () => {
      const toast = toastStore.getSnapshot().find(item => item.id === pending);
      if (toast?.status === 'pending') {
        if (toast.stale) setNotice('Still pending. Check the explorer or wallet history for confirmation.');
        return;
      }
      setPending('');
      if (toast?.status === 'confirmed') {
        setNotice('Pool confirmed. Refresh to see the updated pool list.');
        const dialog = document.querySelector('dialog[open], [role="dialog"]:not(.hidden):not([hidden]):not([aria-hidden="true"])');
        if (!dialog && !document.querySelector('form:focus-within')) window.location.reload();
      } else {
        setNotice(toast?.status === 'failed' ? 'Pool creation failed.' : 'Confirmation tracking stopped. Check wallet history before trying again.');
      }
    };
    const unsubscribe = toastStore.subscribe(update);
    update();
    return () => { unsubscribe(); };
  }, [pending]);

  async function create(fields: FormData, code: string) {
    const account = sourceAccount(context, fields);
    const amount = String(fields.get('amount'));
    const cost = String(fields.get('cost')) || '0';
    const margin = String(fields.get('margin'));
    if (!isValidAmount(amount, 11) || Number(amount) < 40000) throw new Error('Pledge at least 40,000 ML.');
    if (!isValidAmount(cost, 11, true)) throw new Error('Enter a valid cost per block.');
    if (!isValidAmount(margin, 1) || Number(margin) > 100) throw new Error('Enter a margin between 0.1% and 100%.');
    const entered = String(fields.get('address')).trim();
    const decommissionAddress = entered || await freshAddress(account);
    const result = await submitStakeTrade({
      action: 'staking_create_pool',
      params: {
        account, amount: { decimal: amount }, cost_per_block: { decimal: cost },
        margin_ratio_per_thousand: `${margin.replace(/^0+(?=\d)/, '')}%`,
        decommission_address: decommissionAddress, staker_address: null, vrf_public_key: null, options: {},
      },
    }, code);
    if (result.ok) {
      const id = result.results[0]?.tx_id;
      setPending(typeof id === 'string' ? id : '');
      setNotice(id ? '' : 'Pool submitted. Check wallet history for confirmation.');
    }
    return result;
  }

  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} disabled={!!pending}
        className="inline-flex items-center gap-2 min-h-11 rounded-lg bg-mint-700 hover:bg-mint-600 px-4 text-sm font-semibold text-white disabled:opacity-50">
        Create Pool
      </button>
      {(pending || notice) && <span role="status" className="text-xs text-amber-300">{notice || 'Pool submitted. Awaiting confirmation.'}</span>}
      {open && (
        <AuthenticatedActionDialog title="Create Pool" reviewKey={address} submitBlocked={lookingUp} onSubmit={create}
          onClose={() => { replaceAddress(''); setSource(context.scope); setOpen(false); }}>
          <StakingAccount context={context} onSelect={account => { replaceAddress(''); setSource(account); }} />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block text-sm text-gray-300">Pledge amount (ML)
              <input name="amount" type="number" min="40000" step="any" required placeholder="40000" className={inputClass} />
              <span className="text-xs text-gray-400">Minimum 40,000 ML</span>
            </label>
            <label className="block text-sm text-gray-300">Cost per block (ML)
              <input name="cost" type="number" min="0" step="any" defaultValue="0" className={inputClass} />
            </label>
          </div>
          <label className="block text-sm text-gray-300">Margin ratio (%)
            <input name="margin" type="number" min="0.1" max="100" step="0.1" placeholder="5" required className={inputClass} />
            <span className="text-xs text-gray-400">Your share of rewards before distribution to delegators.</span>
          </label>
          <div className="text-sm text-gray-300">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <label htmlFor="pool-decommission">Decommission address</label>
              <button type="button" disabled={source === 'all' || lookingUp} onClick={pickAddress}
                className="min-h-11 text-mint-400 hover:underline disabled:text-gray-500">
                {lookingUp ? 'Finding address…' : 'Use first unused address'}
              </button>
            </div>
            <input id="pool-decommission" name="address" value={address} onChange={e => replaceAddress(e.target.value)}
              placeholder="Use a new wallet address" className={inputClass} />
            {lookupError && <p role="alert" className="mt-1 text-xs text-red-300">{lookupError}</p>}
            <p className="mt-1 text-xs text-gray-400">Only use an address you control. Its key can close the pool. The button or a blank field uses the first unused receive address from the selected account, creating one if needed.</p>
          </div>
        </AuthenticatedActionDialog>
      )}
    </>
  );
}

export function DecommissionButton({ poolId, account }: { poolId: string; account: WalletAccount }) {
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} disabled={submitted}
        className="shrink-0 min-h-11 rounded-lg bg-red-900/40 hover:bg-red-800/60 border border-red-800 px-3 text-sm font-medium text-red-300 disabled:opacity-60">
        {submitted ? 'Dismissal submitted' : 'Dismiss Pool'}
      </button>
      {open && (
        <AuthenticatedActionDialog title="Dismiss Pool" destructive onClose={() => setOpen(false)}
          onSubmit={async (_, code) => {
            const result = await submitStakeTrade({ action: 'staking_decommission_pool',
              params: { account: account.index, pool_id: poolId, output_address: null } }, code);
            if (result.ok) setSubmitted(true);
            return result;
          }}>
          <p>Decommission authority: {accountTitle(account)}</p>
          <p className="text-sm text-gray-300">Pool ID<span className="mt-1 block break-all font-mono text-xs">{poolId}</span></p>
          <p className="rounded-lg bg-red-900/30 p-3 text-sm text-red-200">This permanently closes the pool and returns your stake to your wallet. You cannot undo this action.</p>
        </AuthenticatedActionDialog>
      )}
    </>
  );
}
