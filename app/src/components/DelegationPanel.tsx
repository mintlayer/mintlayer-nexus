"use client";

import { useState } from 'react';
import { CopyButton } from '@/components/CopyButton';
import { AuthenticatedActionDialog } from '@/components/ui/AuthenticatedActionDialog';
import { rpc } from '@/lib/client-rpc';
import { freshAddress, submitStakeTrade } from '@/lib/staking-client';
import { explorerBase } from '@/lib/explorer-base';
import { isValidAmount } from '@/lib/validation';
import type { DelegationInfo } from '@/lib/wallet-rpc';

interface Props {
  poolId: string;
  initialDelegations: DelegationInfo[];
}

const labels = {
  delegation_create: 'Create Delegation',
  delegation_stake: 'Add funds',
  delegation_withdraw: 'Withdraw',
  staking_sweep_delegation: 'Sweep All',
};

type Intent = { action: 'delegation_create' } | {
  action: 'delegation_stake' | 'delegation_withdraw' | 'staking_sweep_delegation';
  delegation: DelegationInfo;
};

async function prepare(intent: Intent, poolId: string, fields: FormData) {
  const base = { account: 0, options: {} };
  if (intent.action === 'delegation_create') {
    return { ...base, pool_id: poolId, address: await freshAddress() };
  }
  const delegation_id = intent.delegation.delegation_id;
  if (intent.action === 'staking_sweep_delegation') {
    return { ...base, delegation_id, destination_address: await freshAddress() };
  }
  const decimal = String(fields.get('amount')).trim();
  if (!isValidAmount(decimal, 11)) throw new Error('Enter a positive ML amount with up to 11 decimal places.');
  const params = { ...base, delegation_id, amount: { decimal } };
  return intent.action === 'delegation_withdraw' ? { ...params, address: await freshAddress() } : params;
}

export default function DelegationPanel({ poolId, initialDelegations }: Props) {
  const [delegations, setDelegations] = useState(initialDelegations);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [notice, setNotice] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const explorer = explorerBase();

  async function submit(fields: FormData, code: string) {
    if (!intent) throw new Error('Select a delegation action.');
    const params = await prepare(intent, poolId, fields);
    const result = await submitStakeTrade({ action: intent.action, params }, code);
    if (!result.ok) return result;

    // A failed refresh must never turn a successful submission into a retry.
    setNotice(intent.action === 'delegation_create'
      ? 'Delegation submitted. Once confirmed, refresh and choose Add funds with a new code.'
      : 'Transaction submitted. Refresh after confirmation to see the updated balance.');
    setRefreshing(true);
    void rpc<DelegationInfo[]>('delegation_list_ids', { account: 0 })
      .then(list => setDelegations(list.filter(d => d.pool_id === poolId)))
      .catch(() => { /* Keep the last known balances. */ })
      .finally(() => setRefreshing(false));
    return result;
  }

  const delegation = intent && 'delegation' in intent ? intent.delegation : null;
  const sweep = intent?.action === 'staking_sweep_delegation';
  const button = 'min-h-11 rounded-lg px-3 text-sm font-medium transition-colors disabled:opacity-50';
  return (
    <div className="mt-4 border-t border-gray-800 pt-4 space-y-3">
      {!delegations.length && !notice && (
        <button type="button" aria-haspopup="dialog" className={`${button} bg-mint-700 hover:bg-mint-600 text-white`}
          onClick={() => setIntent({ action: 'delegation_create' })}>Create Delegation</button>
      )}
      {delegations.map(d => (
        <div key={d.delegation_id} className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-gray-300">
            <span>Delegation ID</span>
            <span className="font-mono">{d.balance.decimal} ML staked</span>
          </div>
          <div className="flex items-center gap-2 font-mono text-xs break-all">
            {explorer ? (
              <a href={`${explorer}/delegation/${d.delegation_id}`} target="_blank" rel="noopener"
                className="text-mint-400 hover:text-mint-300">{d.delegation_id}</a>
            ) : <span>{d.delegation_id}</span>}
            <CopyButton value={d.delegation_id} title="Copy delegation ID" />
          </div>
          <div className="flex flex-wrap gap-2">
            {(['delegation_stake', 'delegation_withdraw', 'staking_sweep_delegation'] as const).map(action => (
              <button key={action} type="button" aria-haspopup="dialog" disabled={refreshing}
                onClick={() => setIntent({ action, delegation: d })}
                className={`${button} ${action === 'staking_sweep_delegation'
                  ? 'text-red-300 hover:bg-red-900/40 sm:ml-auto' : 'bg-gray-700 text-gray-100 hover:bg-gray-600'}`}>
                {labels[action]}
              </button>
            ))}
          </div>
        </div>
      ))}
      {notice && <p className="text-sm text-mint-300" role="status">{notice}</p>}
      {intent && (
        <AuthenticatedActionDialog title={labels[intent.action]} destructive={sweep}
          onClose={() => setIntent(null)} onSubmit={submit}>
          <p className="text-sm text-gray-300">Pool ID<span className="mt-1 block break-all font-mono text-xs">{poolId}</span></p>
          {delegation ? (
            <>
              <p className="text-sm text-gray-300">Delegation ID<span className="mt-1 block break-all font-mono text-xs">{delegation.delegation_id}</span></p>
              <p className="text-sm text-gray-300">Currently staked: <strong>{delegation.balance.decimal} ML</strong></p>
              {sweep ? (
                <p className="rounded-lg bg-red-900/30 p-3 text-sm text-red-200">This withdraws all funds to your wallet and closes this delegation.</p>
              ) : (
                <label className="block text-sm text-gray-300">Amount (ML)
                  <input name="amount" inputMode="decimal" required placeholder="0.00"
                    className="mt-1 block w-full rounded-lg bg-gray-800 border border-gray-700 min-h-11 px-3 font-mono focus:ring-2 focus:ring-mint-600" />
                </label>
              )}
              {intent.action === 'delegation_withdraw' && <p className="text-sm text-gray-400">Funds will return to a receive address in this wallet.</p>}
            </>
          ) : (
            <p className="text-sm text-gray-300">Create a delegation for this pool. No ML is staked yet. After confirmation, choose Add funds to stake ML.</p>
          )}
        </AuthenticatedActionDialog>
      )}
    </div>
  );
}
