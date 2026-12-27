import { useEffect, useState } from 'react';
import type { WalletAccount } from '@/lib/accounts';
import { walletHeaders } from '@/lib/wallet-client';
import { tradingAccountLabel } from './tradingOrders';

type Scan = {
  ok: boolean;
  fungible: { tokenId: string; ticker: string }[];
  nfts: { tokenId: string }[];
};

async function scanIssued(account: number) {
  try {
    const response = await fetch('/api/scan-issued-tokens', { headers: walletHeaders(account) });
    if (!response.ok) return null;
    const data: Scan = await response.json();
    if (!data.ok || !Array.isArray(data.fungible) || !Array.isArray(data.nfts)) return null;
    return [...data.fungible, ...data.nfts.map(({ tokenId }) => ({ tokenId, ticker: 'NFT' }))];
  } catch {
    return null;
  }
}

export default function IssuedAssets({ accounts }: { accounts: WalletAccount[] }) {
  const [scans, setScans] = useState<{ account: WalletAccount; assets: Awaited<ReturnType<typeof scanIssued>> }[]>([]);
  useEffect(() => {
    let active = true;
    // Each wallet scan may itself read several issuance transactions.
    async function scanAccounts() {
      setScans([]);
      for (const account of accounts) {
        const assets = await scanIssued(account.index);
        if (!active) return;
        setScans(previous => [...previous, { account, assets }]);
      }
    }
    void scanAccounts();
    return () => { active = false; };
  }, [accounts]);

  return (
    <section className="mb-6 text-sm text-gray-300">
      <h2 className="mb-2 font-semibold text-gray-200">Issued assets found by wallet scan</h2>
      <ul className="max-h-60 space-y-2 overflow-y-auto">
        {scans.map(({ account, assets }) => assets?.length === 0 ? null : (
          <li key={account.index} className="grid gap-1 break-all sm:grid-cols-3 sm:gap-4">
            <bdi>{tradingAccountLabel(account)}</bdi>
            <div className="space-y-1 sm:col-span-2">
              {assets === null ? <span className="text-amber-300">Scan unavailable</span> : assets.map(({ tokenId, ticker }) => (
                <p key={tokenId}><bdi>{ticker}</bdi> <span className="font-mono text-xs text-gray-400">{tokenId}</span></p>
              ))}
            </div>
          </li>
        ))}
      </ul>
      {scans.length < accounts.length ? <p role="status">Scanning accounts…</p> :
        scans.every(({ assets }) => assets?.length === 0) && <p>No issuance outputs found.</p>}
    </section>
  );
}
