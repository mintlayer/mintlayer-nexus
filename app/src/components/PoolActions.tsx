"use client";

import { useEffect, useState } from 'react';
import { toastStore } from '@/lib/toastStore';
import { freshAddress, submitStakeTrade } from '@/lib/staking-client';
import { mulDecimal } from '@/lib/decimal';
import { isValidAmount } from '@/lib/validation';
import { AuthenticatedActionDialog } from '@/components/ui/AuthenticatedActionDialog';

const inputClass = 'mt-1 block w-full min-h-11 rounded-lg bg-gray-800 border border-gray-700 text-gray-100 px-3 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-mint-600';

export function CreatePoolModal({ initialDecommissionAddress }: { initialDecommissionAddress: string }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState('');
  const [notice, setNotice] = useState('');
  const [address, setAddress] = useState(initialDecommissionAddress);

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
    const amount = String(fields.get('amount'));
    const cost = String(fields.get('cost')) || '0';
    const margin = String(fields.get('margin'));
    if (!isValidAmount(amount, 11) || Number(amount) < 40000) throw new Error('Pledge at least 40,000 ML.');
    if (!isValidAmount(cost, 11, true)) throw new Error('Enter a valid cost per block.');
    if (!isValidAmount(margin, 1) || Number(margin) > 100) throw new Error('Enter a margin between 0.1% and 100%.');
    const entered = String(fields.get('address')).trim();
    if (address && !entered) throw new Error('Enter a decommission address you control.');
    const decommissionAddress = entered || await freshAddress();
    const result = await submitStakeTrade({
      action: 'staking_create_pool',
      params: {
        account: 0, amount: { decimal: amount }, cost_per_block: { decimal: cost },
        margin_ratio_per_thousand: mulDecimal(margin, '10'),
        decommission_address: decommissionAddress, staker_address: null, vrf_public_key: null, options: {},
      },
    }, code);
    if (result.ok) {
      const id = result.results[0]?.tx_id;
      setAddress('');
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
        <AuthenticatedActionDialog title="Create Pool" onClose={() => setOpen(false)} onSubmit={create}>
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
          <label className="block text-sm text-gray-300">Decommission address
            <input name="address" defaultValue={address} required={!!address} placeholder="Use a new wallet address" className={inputClass} />
            <span className="text-xs text-amber-300">This address controls who can dismiss the pool. Only use an address you control.{!address && ' Leave blank to use a receive address from this wallet.'}</span>
          </label>
        </AuthenticatedActionDialog>
      )}
    </>
  );
}

export function DecommissionButton({ poolId }: { poolId: string }) {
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
              params: { account: 0, pool_id: poolId, output_address: null } }, code);
            if (result.ok) setSubmitted(true);
            return result;
          }}>
          <p className="text-sm text-gray-300">Pool ID<span className="mt-1 block break-all font-mono text-xs">{poolId}</span></p>
          <p className="rounded-lg bg-red-900/30 p-3 text-sm text-red-200">This permanently closes the pool and returns your stake to your wallet. You cannot undo this action.</p>
        </AuthenticatedActionDialog>
      )}
    </>
  );
}
