import type { APIRoute } from 'astro';
import { json } from '@/lib/api-utils';
import { isBitcoinEnabled } from '@/lib/bitcoin-wallet';
import { readBitcoinSync, readMintlayerSync } from '@/lib/dashboard-sync';

export const GET: APIRoute = async ({ url }) => {
  const bitcoinOnly = url.searchParams.get('chain') === 'bitcoin';
  const [mintlayer, bitcoin] = await Promise.all([
    bitcoinOnly ? null : readMintlayerSync(),
    isBitcoinEnabled() ? readBitcoinSync() : null,
  ]);
  return json({ mintlayer, bitcoin });
};
