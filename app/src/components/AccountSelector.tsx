import { accountPath, type AccountContext } from '@/lib/accounts';

const scopedRoutes = new Set([
  '/', '/staking', '/balances', '/management/accounts', '/management/addresses',
  '/management/wallet', '/management/settings', '/management/plugins',
  '/management/utxos', '/management/transactions', '/trading', '/token-management', '/bridge',
]);

function switchAccount(value: string) {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  let target = scopedRoutes.has(path) ? path : '/';
  if (target === '/management/transactions') {
    const wallet = new URLSearchParams(location.search).get('wallet');
    if (wallet !== null) target += `?wallet=${encodeURIComponent(wallet)}`;
  }
  location.assign(accountPath(target, value === 'all' ? 'all' : Number(value)));
}

interface Props {
  context: AccountContext;
  mobile?: boolean;
}

export default function AccountSelector({ context, mobile }: Props) {
  if (context.accounts.length <= 1) return null;

  return (
    <select
      aria-label="Account"
      value={context.scope}
      onChange={event => switchAccount(event.currentTarget.value)}
      className={`h-11 w-full min-w-0 truncate rounded-lg border border-gray-700 bg-gray-900 px-3 text-gray-100 scheme-dark focus-visible:outline-2 focus-visible:outline-mint-400 ${mobile ? 'text-base' : 'text-sm'}`}
    >
      <option value="all">All accounts</option>
      {context.accounts.map(({ index, name }) => (
        <option key={index} value={index}>
          Account {index}{name?.trim() && ` — ${name.trim()}`}
        </option>
      ))}
    </select>
  );
}
