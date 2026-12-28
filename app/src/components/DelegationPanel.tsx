import { useState } from 'react';
import { CopyButton } from './CopyButton';
import { AuthenticatedActionDialog } from './ui/AuthenticatedActionDialog';
import StakingAccount, { accountTitle, sourceAccount } from './StakingAccount';
import StakingAmount from './StakingAmount';
import { freshAddress, submitStakeTrade } from '@/lib/staking-client';
import { isValidAmount } from '@/lib/validation';
import type { AccountContext, WalletAccount } from '@/lib/accounts';
import type { DelegationInfo } from '@/lib/wallet-rpc';

type Position = { account: WalletAccount; delegation: DelegationInfo };
interface Props {
  context: AccountContext;
  poolId?: string;
  initialDelegations: Position[];
}
const labels = {
  delegation_create: 'Create Delegation', delegation_stake: 'Add funds',
  delegation_withdraw: 'Withdraw', staking_sweep_delegation: 'Sweep All',
};
type Intent = { action: 'delegation_create' } | (Position & {
  action: 'delegation_stake' | 'delegation_withdraw' | 'staking_sweep_delegation';
});
const short = (id: string) => id.length > 20 ? `${id.slice(0, 10)}…${id.slice(-7)}` : id;
const input = 'mt-1 block w-full rounded-lg bg-gray-800 border border-gray-700 min-h-11 px-3 font-mono text-sm';

async function prepare(context: AccountContext, intent: Intent, poolId: string | undefined, fields: FormData) {
  const account = intent.action === 'delegation_create' ? sourceAccount(context, fields) : intent.account.index;
  const base = { account, options: {} };
  if (intent.action === 'delegation_create') {
    const pool_id = poolId || String(fields.get('pool') ?? '').trim();
    if (!poolId && !/^[a-z0-9]{10,120}$/i.test(pool_id)) throw new Error('Enter a valid pool ID.');
    return { ...base, pool_id, address: await freshAddress(account) };
  }
  const delegation_id = intent.delegation.delegation_id;
  if (intent.action === 'staking_sweep_delegation') {
    return { ...base, delegation_id, destination_address: await freshAddress(account) };
  }
  const decimal = String(fields.get('amount')).trim();
  if (!isValidAmount(decimal, 11)) throw new Error('Enter a positive ML amount with up to 11 decimal places.');
  const params = { ...base, delegation_id, amount: { decimal } };
  return intent.action === 'delegation_withdraw' ? { ...params, address: await freshAddress(account) } : params;
}

export default function DelegationPanel({ context, poolId, initialDelegations }: Props) {
  const [intent, setIntent] = useState<Intent | null>(null);
  const [notice, setNotice] = useState('');
  async function submit(fields: FormData, code: string) {
    if (!intent) throw new Error('Select a delegation action.');
    const params = await prepare(context, intent, poolId, fields);
    const result = await submitStakeTrade({ action: intent.action, params }, code);
    if (result.ok) setNotice(intent.action === 'delegation_create'
      ? 'Delegation submitted. Refresh after confirmation to add funds.'
      : 'Transaction submitted. Refresh after confirmation to see the new balance.');
    return result;
  }
  const position = intent && 'delegation' in intent ? intent : null;
  const targetPool = position?.delegation.pool_id ?? poolId;
  const sweep = intent?.action === 'staking_sweep_delegation';
  const button = 'min-h-11 px-2 text-sm font-medium text-mint-400 hover:underline';
  return (
    <section className="mt-8" aria-label="Your delegations">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Your delegations</h2>
        <button type="button" aria-haspopup="dialog" className={button} onClick={() => setIntent({ action: 'delegation_create' })}>Create Delegation</button>
      </div>
      {notice && <p className="text-sm text-gray-300" role="status">{notice}</p>}
      <div className="divide-y divide-gray-800">
        {initialDelegations.map(({ account, delegation: d }) => (
          <div key={`${account.index}:${d.delegation_id}`} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
            <div className="min-w-0 break-all">
              <div className="flex items-center gap-2"><span className="font-mono" title={d.delegation_id}>{short(d.delegation_id)}</span><CopyButton value={d.delegation_id} title="Copy delegation ID" /></div>
              <span className="text-gray-400">{context.accounts.length > 1 && `${accountTitle(account)} · `}Pool {short(d.pool_id)}</span>
            </div>
            <StakingAmount atoms={d.balance.atoms} />
            <div className="flex flex-wrap">
              {(['delegation_stake', 'delegation_withdraw', 'staking_sweep_delegation'] as const).map(action => (
                <button key={action} type="button" aria-haspopup="dialog" onClick={() => setIntent({ action, account, delegation: d })} className={button}>{labels[action]}</button>
              ))}
            </div>
          </div>
        ))}
      </div>
      {intent && (
        <AuthenticatedActionDialog title={labels[intent.action]} destructive={sweep} onClose={() => setIntent(null)} onSubmit={submit}>
          {position ? <p>{accountTitle(position.account)}</p> : <StakingAccount context={context} />}
          {targetPool ? <p className="text-sm text-gray-300">Pool ID<span className="mt-1 block break-all font-mono text-xs">{targetPool}</span></p>
            : <label className="block text-sm">Pool ID<input name="pool" className={input} required maxLength={120} /></label>}
          {position ? <>
            <p className="text-sm text-gray-300">Delegation ID<span className="mt-1 block break-all font-mono text-xs">{position.delegation.delegation_id}</span></p>
            <p className="text-sm text-gray-300">Currently staked: <strong>{position.delegation.balance.decimal} ML</strong></p>
            {sweep ? <p className="text-sm text-amber-300">This withdraws all funds to this account and closes the delegation.</p>
              : <label className="block text-sm text-gray-300">Amount (ML)<input name="amount" inputMode="decimal" required placeholder="0.00" className={input} /></label>}
            {intent.action === 'delegation_withdraw' && <p className="text-sm text-gray-400">Funds return to a receive address in this account.</p>}
          </> : <p className="text-sm text-gray-300">No ML is staked yet. After confirmation, choose Add funds to stake ML.</p>}
        </AuthenticatedActionDialog>
      )}
    </section>
  );
}
