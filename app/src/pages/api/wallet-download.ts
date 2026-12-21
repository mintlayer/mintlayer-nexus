import type { APIRoute } from 'astro';
import { readFile } from 'node:fs/promises';
import { LOGIN_BODY_LIMIT, readFormWithinLimit } from '@/lib/api-utils';
import { requireStepUp } from '@/lib/step-up';
import { WALLET_FILENAME } from '@/lib/paths';
import { walletInfo } from '@/lib/wallet-rpc';
import { withDisplayedWallet } from '@/lib/wallet-selection';

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const form = await readFormWithinLimit(request, LOGIN_BODY_LIMIT);
  if (!form) return new Response('Invalid form submission.', { status: 400, headers });
  return withDisplayedWallet(form.get('wallet_id'), walletInfo, async wallet => {
    const step = requireStepUp(form.get('totp_code'), request, clientAddress);
    if (!step.ok) return new Response(step.error, { status: step.status, headers });
    try {
      const data = await readFile(wallet.local);
      return new Response(new Uint8Array(data), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${WALLET_FILENAME}.backup"`,
          'Content-Length': String(data.length),
          ...headers,
        },
      });
    } catch {
      return new Response('Cannot read the selected wallet. Check the wallet file before backing up.', { status: 409, headers });
    }
  });
};
