import type { APIRoute } from 'astro';
import { accountContext, AccountUnavailable } from '@/lib/accounts';
import { json } from '@/lib/api-utils';
import { readStaking } from '@/lib/staking-overview';
import { walletInfo } from '@/lib/wallet-rpc';
import { walletNetwork, withDisplayedWallet } from '@/lib/wallet-selection';

export const GET: APIRoute = async ({ request }) => {
  const network = walletNetwork();
  if (request.headers.get('X-Nexus-Network') !== network) return json({ error: 'Verify the network.' }, 409);
  return withDisplayedWallet(request.headers.get('X-Nexus-Wallet'), walletInfo, async (_, info) => {
    try {
      const context = accountContext(info, network, new URL(request.url).searchParams);
      const result = await readStaking(context, { deferStatus: true });
      if (result.missingPools || result.missingOwners || result.missingDelegations) return json({ error: 'Incomplete data.' }, 503);
      return json({ revision: result.revision });
    } catch (error) {
      return json({ error: 'Staking data unavailable.' }, error instanceof AccountUnavailable ? 409 : 503);
    }
  }, true);
};
