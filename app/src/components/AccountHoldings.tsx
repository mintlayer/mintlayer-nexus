import { hexToText } from '@/lib/token-utils';
import type { TokenInfo } from '@/lib/wallet-rpc';
import type { loadHoldings } from './loadHoldings';
import { tradingAccountLabel } from './tradingOrders';

function assetLabel(info: TokenInfo | undefined) {
  if (info?.type === 'FungibleToken') return hexToText(info.content.token_ticker) || 'Token';
  if (info?.type === 'NonFungibleToken') {
    const meta = info.content.metadata;
    return `NFT · ${hexToText(meta?.name) || hexToText(meta?.ticker) || 'Unnamed'}`;
  }
  return 'Asset · metadata unavailable';
}

export default function AccountHoldings({ holdings }: { holdings: Awaited<ReturnType<typeof loadHoldings>> }) {
  return (
    <section className="mb-4 rounded-xl border border-gray-800 bg-gray-900 text-sm">
      <h2 className="px-4 py-3 font-semibold text-gray-200">Unlocked holdings · All accounts</h2>
      {!holdings ? (
        <p className="px-4 pb-3 text-amber-300">Some accounts are unavailable. Refresh to see totals.</p>
      ) : (
        <ul className="max-h-80 overflow-y-auto divide-y divide-gray-800 border-t border-gray-800">
          {holdings.map(({ id, info, total, sources }) => (
            <li key={id ?? 'native'} className="grid gap-2 break-all px-4 py-3 sm:grid-cols-2 sm:gap-6">
              <div>
                <div className="flex flex-wrap justify-between gap-x-3 font-semibold text-gray-100">
                  <bdi>{id === null ? 'ML' : assetLabel(info)}</bdi>
                  <span className="font-mono">{total}</span>
                </div>
                {id !== null && <p className="mt-1 font-mono text-xs text-gray-400">{id}</p>}
              </div>
              <dl className="space-y-1 text-xs text-gray-300">
                {sources.map(({ account, decimal }) => (
                  <div key={account.index} className="flex flex-wrap justify-between gap-x-3">
                    <dt><bdi>{tradingAccountLabel(account)}</bdi></dt>
                    <dd className="font-mono">{decimal}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
