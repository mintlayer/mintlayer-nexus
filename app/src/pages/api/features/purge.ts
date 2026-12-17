import type { APIRoute } from 'astro';
import { json } from '@/lib/api-utils';
import { requireStepUp, totpFromBody } from '@/lib/step-up';
import {
  isFeatureEnablerAvailable,
  isFeatureService,
  isRequestPending,
  queueFeatureRequest,
  SERVICE_ACTIONS,
} from '@/lib/feature-requests';

/**
 * POST /api/features/purge - stop the local Bitcoin service (if running) and
 * delete downloaded Bitcoin Core blocks + BDK wallet sync cache (`bitcoin-data`
 * and `bitcoin-wallet-data`) to reclaim SSD space.
 *
 * Always requires a fresh single-use 2FA TOTP code (both Desktop and Docker)
 * because wiping local chain data is destructive and requires a full resync
 * if re-enabled later.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  const available = await isFeatureEnablerAvailable();
  if (!available) {
    return json(
      {
        ok: false,
        error:
          'Optional services are managed from the host on this install (stop the bitcoin profile and remove bitcoin-data/ manually)',
      },
      503,
    );
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid request body' }, 400);
  }

  if (!isFeatureService(body.service)) {
    return json({ ok: false, error: 'Unknown service' }, 400);
  }
  const service = body.service;

  if (!(SERVICE_ACTIONS[service] as readonly string[]).includes('purge')) {
    return json({ ok: false, error: 'Data purge is not supported for this service' }, 400);
  }

  if (await isRequestPending(service)) {
    return json({ ok: false, error: 'A request for this service is already queued' }, 409);
  }

  const stepUp = requireStepUp(totpFromBody(body), request, clientAddress as string | undefined);
  if (!stepUp.ok) {
    return json({ ok: false, error: stepUp.error }, stepUp.status);
  }

  try {
    if (!(await queueFeatureRequest({ action: 'purge', service }))) {
      return json({ ok: false, error: 'A request for this service is already queued' }, 409);
    }
  } catch {
    return json({ ok: false, error: 'Could not write the request - check the feature-enabler volume.' }, 503);
  }

  return json({ ok: true, queued: true, service }, 202);
};
