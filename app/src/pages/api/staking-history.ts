import type { APIRoute } from 'astro';
import { accountContext, AccountUnavailable } from '@/lib/accounts';
import { json } from '@/lib/api-utils';
import { historyQuery, loadHistory } from '@/lib/staking-source';
import { walletInfo } from '@/lib/wallet-rpc';
import { walletNetwork, withDisplayedWallet } from '@/lib/wallet-selection';

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  const network = walletNetwork();
  if (request.headers.get('X-Nexus-Network') !== network) return json({ error: 'Verify the selected network.' }, 409);
  try {
    const query = historyQuery(url.searchParams);
    let context;
    const check = await withDisplayedWallet(request.headers.get('X-Nexus-Wallet'), walletInfo, async (_, info) => {
      context = accountContext(info, network, url.searchParams);
      return new Response(null, { status: 204 });
    }, true);
    if (!context) return check;
    return json(await loadHistory(context, query));
  } catch (error) {
    if (error instanceof AccountUnavailable) return json({ error: error.message }, 409);
    if (error instanceof RangeError) return json({ error: 'Invalid history filter.' }, 400);
    return json({ error: 'Block history unavailable.' }, 503);
  }
};
