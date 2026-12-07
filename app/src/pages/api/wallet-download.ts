import type { APIRoute } from 'astro';
import { LOGIN_BODY_LIMIT, readFormWithinLimit } from '@/lib/api-utils';
import { requireStepUp } from '@/lib/step-up';

const WALLET_FILENAME = 'mintlayer.wallet';
// ./mintlayer-data/ on host is mounted at /app/mintlayer-data/ in the web-gui container
const LOCAL_PATH = `/app/mintlayer-data/${WALLET_FILENAME}`;

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const form = await readFormWithinLimit(request, LOGIN_BODY_LIMIT);
  if (!form) return new Response('Invalid form submission.', { status: 400, headers });
  const step = requireStepUp(form.get('totp_code'), request, clientAddress);
  if (!step.ok) return new Response(step.error, { status: step.status, headers });

  const { readFile } = await import('node:fs/promises');
  let data: Buffer;
  try {
    data = await readFile(LOCAL_PATH);
  } catch {
    return new Response('Wallet file not found or not readable.', { status: 404, headers });
  }

  return new Response(new Uint8Array(data), {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${WALLET_FILENAME}.backup"`,
      'Content-Length': String(data.length),
      'Cache-Control': 'no-store',
    },
  });
};
