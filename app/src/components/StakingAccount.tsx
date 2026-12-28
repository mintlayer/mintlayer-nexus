import { accountLabel, selectedAccounts, type AccountContext, type WalletAccount } from '@/lib/accounts';

export function sourceAccount(context: AccountContext, fields: FormData) {
  const choice = String(fields.get('account'));
  const selected = selectedAccounts(context).find(a => String(a.index) === choice);
  if (!selected) throw new Error('Choose a source account.');
  return selected.index;
}

export function accountTitle(account: WalletAccount) {
  return account.name?.trim() ? `${accountLabel(account)} (Account ${account.index})` : accountLabel(account);
}

export default function StakingAccount({ context, onSelect }: { context: AccountContext; onSelect?: (account: number) => void }) {
  if (context.scope !== 'all') return <>
    <input type="hidden" name="account" value={context.scope} />
    {context.accounts.length > 1 && <p>{accountTitle(context.accounts[context.scope])}</p>}
  </>;
  return <label className="block text-sm text-gray-300">Source account
    <select name="account" defaultValue="" onChange={event => onSelect?.(Number(event.currentTarget.value))} className="mt-1 block w-full rounded-lg bg-gray-800 px-3 min-h-11" required>
      <option disabled value="">Choose an account</option>
      {context.accounts.map(account => <option key={account.index} value={account.index}>{accountTitle(account)}</option>)}
    </select>
  </label>;
}
