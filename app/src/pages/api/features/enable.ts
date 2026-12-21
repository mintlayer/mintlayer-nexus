import type { APIRoute } from 'astro';
import { json } from '@/lib/api-utils';
import { requireStepUp, totpFromBody } from '@/lib/step-up';
import {
  SERVICE_ACTIONS,
  isBitcoinNetwork,
  isFeatureEnablerAvailable,
  isFeatureService,
  isRequestPending,
  queueFeatureRequest,
} from '@/lib/feature-requests';
import { isBitcoinEnabled } from '@/lib/bitcoin-wallet';
import { isDesktopRuntime } from '@/lib/paths';

/**
 * POST /api/features/enable - queue an optional-service start (bitcoin or
 * indexer profile) for the feature-enabler sidecar. The compose work happens
 * asynchronously outside this process; the UI follows up by polling
 * /api/features/status and the service health endpoints.
 *
 * Auth: session (middleware) + fresh single-use TOTP. Starting a profile has
 * real host impact (the bitcoin node can pull hundreds of GB), so a stolen
 * session alone must not be able to trigger it.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  const available = await isFeatureEnablerAvailable();
  if (!available) {
    return json(
      {
        ok: false,
        error:
          'Optional services are managed from the host on this install (docker compose --profile <name> up -d)',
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

  // Reconfigure only storage mode. The supervisor owns the active network;
  // never infer it from a stale browser status response or switch networks.
  if (body.action === 'mode') {
    if (!isDesktopRuntime() || body.service !== 'bitcoin' || typeof body.pruned !== 'boolean' || 'network' in body || 'services' in body) {
      return json({ ok: false, error: 'Invalid Bitcoin mode change' }, 400);
    }
    if (!isBitcoinEnabled() || await isRequestPending('bitcoin')) {
      return json({ ok: false, error: 'Bitcoin must be enabled and idle to change mode' }, 409);
    }
    try {
      const queued = await queueFeatureRequest({ action: 'mode', service: 'bitcoin', pruned: body.pruned });
      return queued ? json({ ok: true, queued: true, service: 'bitcoin' }, 202)
        : json({ ok: false, error: 'A request is already queued' }, 409);
    } catch {
      return json({ ok: false, error: 'Could not queue Bitcoin mode change' }, 503);
    }
  }
  const isBatch = Array.isArray(body.services);
  const rawItems: Record<string, unknown>[] = isBatch
    ? (body.services as unknown[]).filter(
        (item): item is Record<string, unknown> => typeof item === 'object' && item !== null,
      )
    : [body];

  if (isBatch && (rawItems.length === 0 || rawItems.length !== (body.services as unknown[]).length)) {
    return json({ ok: false, error: 'Invalid services list' }, 400);
  }

  type ParsedEnableItem =
    | { service: 'indexer' }
    | { service: 'bitcoin'; network: 'mainnet' | 'testnet' | 'regtest'; pruned: boolean };

  const items: ParsedEnableItem[] = [];
  const seen = new Set<string>();

  for (const item of rawItems) {
    if (!isFeatureService(item.service)) {
      return json({ ok: false, error: 'Unknown service' }, 400);
    }
    const svc = item.service;
    // SERVICE_ACTIONS also covers 'web-gui' (upgrade/rollback) - that flow is
    // managed elsewhere. Rejecting it here (before step-up) keeps a mismatched
    // action/service pair from burning a TOTP and then failing in
    // queueFeatureRequest as a misleading 503.
    if (!(SERVICE_ACTIONS[svc] as readonly string[]).includes('enable')) {
      return json({ ok: false, error: 'Unknown service' }, 400);
    }
    if (seen.has(svc)) {
      return json({ ok: false, error: `Duplicate service: ${svc}` }, 400);
    }
    seen.add(svc);

    if (svc === 'bitcoin') {
      const network = item.network === undefined ? 'mainnet' : item.network;
      if (!isBitcoinNetwork(network)) {
        return json({ ok: false, error: 'Network must be mainnet, testnet or regtest' }, 400);
      }
      if (isBitcoinEnabled()) {
        return json({ ok: false, error: 'Bitcoin is already enabled' }, 409);
      }
      if (await isRequestPending('bitcoin')) {
        return json({ ok: false, error: 'A request for this service is already queued' }, 409);
      }
      items.push({ service: 'bitcoin', network, pruned: item.pruned !== false });
    } else if (svc === 'indexer') {
      if (process.env.INDEXER_ENABLED === 'true') {
        return json({ ok: false, error: 'The indexer is already enabled' }, 409);
      }
      if (await isRequestPending('indexer')) {
        return json({ ok: false, error: 'A request for this service is already queued' }, 409);
      }
      items.push({ service: 'indexer' });
    }
  }

  if (!isDesktopRuntime()) {
    const stepUp = requireStepUp(totpFromBody(body), request, clientAddress as string | undefined);
    if (!stepUp.ok) {
      return json({ ok: false, error: stepUp.error }, stepUp.status);
    }
  }

  try {
    for (const item of items) {
      const queued =
        item.service === 'bitcoin'
          ? await queueFeatureRequest({
              action: 'enable',
              service: 'bitcoin',
              network: item.network,
              pruned: item.pruned,
            })
          : await queueFeatureRequest({ action: 'enable', service: 'indexer' });
      if (!queued) {
        return json({ ok: false, error: 'A request for this service is already queued' }, 409);
      }
    }
  } catch {
    // A filesystem failure (volume missing or full) must not read as an
    // opaque 500 after the 2FA code was consumed.
    return json({ ok: false, error: 'Could not write the request - check the feature-enabler volume.' }, 503);
  }

  if (isBatch) {
    return json({ ok: true, queued: true, services: items.map((i) => i.service) }, 202);
  }
  return json({ ok: true, queued: true, service: items[0].service }, 202);
};
