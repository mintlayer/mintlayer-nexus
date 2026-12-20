import { randomUUID } from 'node:crypto';
import type { APIRoute } from 'astro';
import { json, readJsonWithinLimit } from '@/lib/api-utils';
import { deletePref, getPref, setPref, withPrefsTransaction } from '@/lib/prefs-db';
import { requireStepUp } from '@/lib/step-up';
import { isPositiveDecimal } from '@/lib/validation';

// One unresolved deposit per installation, independent of browser, wallet or
// session. Never store a signed transaction, intent, or authenticator code.
const KEY = 'bridge.pending';
const headers = { 'Cache-Control': 'no-store' };
export interface PendingDeposit {
  id: string;
  startedAt: number;
  direction: 'm2e' | 'e2m';
  asset: string;
  amount: string;
  receiver: string;
  hash?: string;
}
const invalid = () => json({ ok: false, error: 'Invalid deposit reference.' }, 400, headers);
const ok = (pending: PendingDeposit | null) => json({ ok: true, pending }, 200, headers);
export const GET: APIRoute = () => ok(getPref<PendingDeposit>(KEY));

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const body = await readJsonWithinLimit<Record<string, unknown>>(request, 4096);
  if (!body) return invalid();
  return withPrefsTransaction(() => {
    const pending = getPref<PendingDeposit>(KEY);
    if (body.action === 'reserve') {
      if (pending) return json({ ok: false, pending, error: 'Another deposit still needs verification.' }, 409, headers);
      const { direction, asset, amount, receiver } = body;
      if ((direction !== 'm2e' && direction !== 'e2m') || typeof asset !== 'string' || !asset || asset.length > 64 ||
          typeof amount !== 'string' || amount.length > 80 || !isPositiveDecimal(amount) ||
          typeof receiver !== 'string' || !receiver.trim() || receiver.length > 256) return invalid();
      const entry: PendingDeposit = { id: randomUUID(), startedAt: Date.now(), direction, asset, amount, receiver };
      setPref(KEY, entry);
      return ok(entry);
    }
    if (!pending || body.id !== pending.id) return json({ ok: false, error: 'Deposit changed. Reload the bridge.' }, 409, headers);
    if (body.action === 'hash') {
      if (pending.direction !== 'e2m' || typeof body.hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(body.hash) ||
          (pending.hash && pending.hash !== body.hash)) return invalid();
      const updated = { ...pending, hash: body.hash };
      setPref(KEY, updated);
      return ok(updated);
    }
    if (body.action === 'ack') {
      if (typeof body.uuid !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.uuid)) return invalid();
      setPref('bridge.last_submission', { ...pending, uuid: body.uuid });
    } else if (body.action === 'resolve' && body.verified === true) {
      // Do not allow another tab to clear an ordinary in-flight API call.
      if (Date.now() - pending.startedAt < 300_000) return json({ ok: false, error: 'Wait at least five minutes and verify the outcome before clearing.' }, 409, headers);
      const step = requireStepUp(body.totp_code, request, clientAddress);
      if (!step.ok) return json({ ok: false, error: step.error }, step.status, headers);
      setPref('bridge.last_submission', { ...pending, manuallyReviewedAt: Date.now() });
    } else return invalid();
    deletePref(KEY);
    return ok(null);
  });
};
