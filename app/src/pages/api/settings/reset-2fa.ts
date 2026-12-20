import type { APIRoute } from 'astro';
import { getClientAddress } from '@/lib/auth';
import { rotateTotp } from '@/lib/totp-rotation';
import { json, LOGIN_BODY_LIMIT, readFormWithinLimit } from '@/lib/api-utils';

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const form = await readFormWithinLimit(request, LOGIN_BODY_LIMIT);
  if (!form) return json({ ok: false, error: 'Invalid request body' }, 400);
  const code = form.get('totp_code');
  const result = rotateTotp(request, getClientAddress(request, clientAddress),
    typeof code === 'string' ? code : '', form.get('confirm') === '1');
  return json(result, result.ok ? 200 : result.status, { 'Cache-Control': 'no-store' });
};
