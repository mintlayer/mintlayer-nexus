import type { APIRoute } from 'astro';
import { json } from '@/lib/api-utils';
import { rpcCall, WalletRpcError } from '@/lib/wallet-rpc';
import { requireStepUp, totpFromBody } from '@/lib/step-up';
import { isValidAmount } from '@/lib/validation';

/**
 * POST /api/stake-trade - TOTP-gated staking & trading transaction endpoint.
 *
 * Delegation staking/withdrawal, pool creation/decommissioning and order
 * creation/filling/cancellation all sign on-chain transactions that move
 * funds (or burn creation fees) - they require a fresh TOTP code (step-up)
 * on top of the session cookie, exactly like /api/send and /api/token-manage.
 * These methods are intentionally absent from the browser/plugin RPC
 * allowlist, so this is the only path - a stolen session cookie alone cannot
 * stake, withdraw, create a pool, or place/fill orders.
 *
 * Accepts a single action ({action, params}) or a small ordered batch
 * ({actions: [...]}) so compound user intents (create delegation + initial
 * stake) burn exactly ONE code.
 *
 * Every action has a strict per-action parameter whitelist validated BEFORE
 * the TOTP code is burned, so knowable failures never consume a code.
 * The daemon remains the authoritative validator for chain-level semantics.
 */

type Params = Record<string, unknown>;

const ACTIONS = new Set([
  'delegation_create',
  'delegation_stake',
  'delegation_withdraw',
  'staking_sweep_delegation',
  'staking_create_pool',
  'staking_decommission_pool',
  'order_create',
  'order_fill',
  'order_conclude',
  'order_freeze',
]);

const MAX_BATCH = 5;

// Charset/length bounds for chain identifiers and addresses. The daemon
// validates semantics (checksum, network prefix); this only stops garbage
// before a code is burned.
const ID_RE = /^[a-z0-9]{10,120}$/i;
// Core interprets a bare "1" as 100%. Require explicit units even for old clients.
const POOL_MARGIN = /^(?:0\.[1-9]|[1-9]\d?(?:\.\d)?|100(?:\.0)?)%$/;
// The native coin carries 11 decimals (1 ML = 10^11 atoms, consensus
// conventions). ML-denominated amounts are pre-burn validated against 11 so
// an over-precise value 400s here instead of dying daemon-side after the
// code check. Token legs keep the 0-18 token decimal range.
const COIN_DECIMALS = 11;

function isStr(v: unknown, re: RegExp): boolean {
  return typeof v === 'string' && re.test(v);
}

function isObj(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isAmountField(v: unknown): boolean {
  return isObj(v) && typeof (v as Params).decimal === 'string' &&
    isValidAmount((v as Params).decimal as string, 18);
}

// ML-denominated variant: the coin's own precision cap applies.
function isMlAmount(v: unknown, allowZero = false): boolean {
  return isObj(v) && typeof (v as Params).decimal === 'string' &&
    isValidAmount((v as Params).decimal as string, COIN_DECIMALS, allowZero);
}

// Order legs carry either a decimal or an atom amount (NFTs trade in atoms).
// maxDecimals differs per leg type: Coin legs are ML (11), token legs use
// the token's own 0-18 range.
function isCoinAmount(v: unknown, maxDecimals: number): boolean {
  if (!isObj(v)) return false;
  const a = v as Params;
  if (typeof a.decimal === 'string') return isValidAmount(a.decimal, maxDecimals);
  // Atoms path must be a positive integer string: a zero amount is rejected
  // daemon-side as a zero-value order, which would burn a TOTP code on a
  // knowable 400 (the decimal path already enforces > 0 via isValidAmount).
  return typeof a.atoms === 'string' && /^[1-9][0-9]{0,39}$/.test(a.atoms);
}

// give/ask leg: Coin (ML) or Token (id + amount)
function isOrderLeg(v: unknown): boolean {
  if (!isObj(v)) return false;
  const leg = v as Params;
  if (leg.type === 'Coin') {
    return isObj(leg.content) && isCoinAmount((leg.content as Params).amount, COIN_DECIMALS);
  }
  if (leg.type === 'Token') {
    if (!isObj(leg.content)) return false;
    const c = leg.content as Params;
    return isStr(c.id, ID_RE) && isCoinAmount(c.amount, 18);
  }
  return false;
}

function validateParams(action: string, p: Params): string | null {
  const opts = 'options' in p && p.options !== undefined ? (isObj(p.options) ? null : 'options must be an object') : null;
  if (opts) return opts;

  switch (action) {
    case 'delegation_create': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.pool_id, ID_RE)) return 'pool_id is required';
      if (!isStr(p.address, ID_RE)) return 'address is required';
      return null;
    }
    case 'delegation_stake': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.delegation_id, ID_RE)) return 'delegation_id is required';
      if (!isMlAmount(p.amount)) return 'amount is invalid';
      return null;
    }
    case 'delegation_withdraw': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.delegation_id, ID_RE)) return 'delegation_id is required';
      if (!isMlAmount(p.amount)) return 'amount is invalid';
      if (!isStr(p.address, ID_RE)) return 'address is required';
      return null;
    }
    case 'staking_sweep_delegation': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.delegation_id, ID_RE)) return 'delegation_id is required';
      if (!isStr(p.destination_address, ID_RE)) return 'destination_address is required';
      return null;
    }
    case 'staking_create_pool': {
      if (p.account !== 0) return 'account must be 0';
      if (!isMlAmount(p.amount)) return 'amount is invalid';
      // ML per block: the coin precision cap applies here too.
      if (!isMlAmount(p.cost_per_block, true)) return 'cost_per_block is invalid';
      if (!isStr(p.margin_ratio_per_thousand, POOL_MARGIN)) return 'Enter a margin between 0.1% and 100%. Refresh the page if needed.';
      if (!isStr(p.decommission_address, ID_RE)) return 'decommission_address is required';
      if (p.staker_address !== undefined && p.staker_address !== null) return 'staker_address must be null';
      if (p.vrf_public_key !== undefined && p.vrf_public_key !== null) return 'vrf_public_key must be null';
      return null;
    }
    case 'staking_decommission_pool': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.pool_id, ID_RE)) return 'pool_id is required';
      if (p.output_address !== undefined && p.output_address !== null) return 'output_address must be null';
      return null;
    }
    case 'order_create': {
      if (p.account !== 0) return 'account must be 0';
      if (!isOrderLeg(p.give)) return 'give leg is invalid';
      if (!isOrderLeg(p.ask)) return 'ask leg is invalid';
      if (!isStr(p.conclude_address, ID_RE)) return 'conclude_address is required';
      return null;
    }
    case 'order_fill': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.order_id, ID_RE)) return 'order_id is required';
      // Denominated in the ASK leg's currency, which may be a token with
      // up to 18 decimals - the order itself is not loaded here, so the
      // generic (looser) bound is the only correct pre-burn check.
      if (!isAmountField(p.fill_amount_in_ask_currency)) return 'fill amount is invalid';
      if (p.output_address !== undefined && p.output_address !== null) return 'output_address must be null';
      return null;
    }
    case 'order_conclude': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.order_id, ID_RE)) return 'order_id is required';
      if (p.output_address !== undefined && p.output_address !== null) return 'output_address must be null';
      return null;
    }
    case 'order_freeze': {
      if (p.account !== 0) return 'account must be 0';
      if (!isStr(p.order_id, ID_RE)) return 'order_id is required';
      if (p.output_address !== undefined && p.output_address !== null) return 'output_address must be null';
      return null;
    }
    default:
      return 'Unknown action';
  }
}

interface BatchItem {
  action: string;
  params: Params;
}

export const POST: APIRoute = async ({ request, clientAddress }) => {
  let body: Record<string, unknown> = {};
  let items: BatchItem[] = [];
  try {
    body = (await request.json()) as Record<string, unknown>;
    const raw = Array.isArray(body.actions) ? body.actions : (body.action ? [body] : null);
    if (!raw) {
      return json({ ok: false, error: 'Invalid request body' }, 400);
    }
    if (raw.length < 1 || raw.length > MAX_BATCH) {
      return json({ ok: false, error: `actions must contain 1-${MAX_BATCH} items` }, 400);
    }
    for (const entry of raw) {
      if (!isObj(entry) || typeof (entry as Params).action !== 'string' || !isObj((entry as Params).params)) {
        return json({ ok: false, error: 'Invalid request body' }, 400);
      }
      items.push({ action: (entry as Params).action as string, params: (entry as Params).params as Params });
    }
  } catch {
    return json({ ok: false, error: 'Invalid request body' }, 400);
  }

  // Validate everything BEFORE burning the code: a knowable 400 must not
  // cost the user their authenticator code (same ordering as the bridge
  // intent and token-manage endpoints).
  for (const item of items) {
    if (!ACTIONS.has(item.action)) {
      return json({ ok: false, error: 'Unknown action' }, 400);
    }
    const invalid = validateParams(item.action, item.params);
    if (invalid) {
      return json({ ok: false, error: `${item.action}: ${invalid}` }, 400);
    }
  }

  // The daemon's jsonrpsee layer decodes named params into structs with no
  // field defaults: `options` is REQUIRED on every tx method and optional
  // address fields must still be PRESENT as null. Older UI call sites omit
  // them, which made cancel/conclude/decommission fail with "missing field
  // options" AFTER the TOTP code was burned. Inject the safe defaults here
  // so a knowable daemon rejection never consumes a code.
  for (const item of items) {
    if (item.params.options === undefined) item.params.options = {};
    if (item.action === 'staking_create_pool') {
      if (item.params.staker_address === undefined) item.params.staker_address = null;
      if (item.params.vrf_public_key === undefined) item.params.vrf_public_key = null;
    }
    if (item.action === 'staking_decommission_pool' || item.action === 'order_fill' || item.action === 'order_conclude') {
      if (item.params.output_address === undefined) item.params.output_address = null;
    }
  }

  const owned = new Map<number, Set<string>>();
  for (const { action, params } of items) {
    if (action !== 'staking_decommission_pool') continue;
    const account = params.account as number;
    try {
      if (!owned.has(account)) {
        const pools = await rpcCall<{ pool_id: string }[]>('staking_list_owned_pools_for_decommission', { account });
        owned.set(account, new Set(pools.map(pool => pool.pool_id)));
      }
    } catch {
      return json({ ok: false, error: 'Cannot verify pool ownership. No request was submitted.' }, 503);
    }
    if (!owned.get(account)?.has(params.pool_id as string)) {
      return json({ ok: false, error: 'This account does not control the decommission key for this pool.' }, 409);
    }
  }

  const stepUp = requireStepUp(totpFromBody(body), request, clientAddress as string | undefined);
  if (!stepUp.ok) {
    return json({ ok: false, error: stepUp.error }, stepUp.status);
  }

  const results: Record<string, unknown>[] = [];
  try {
    for (const item of items) {
      results.push(await rpcCall<Record<string, unknown>>(item.action, item.params));
    }
    return json({ ok: true, results });
  } catch (err) {
    // Step-up already ran: the TOTP code is burned even though a later
    // action in the batch may not have been submitted. Flag it so the UI
    // can ask for a FRESH code instead of the user silently retrying the
    // dead one. `completed` says how many actions did succeed.
    if (err instanceof WalletRpcError) {
      // Transport-class failures (-32000/-32001/5xx) carry the daemon URL in
      // their message - never forward those to the browser (mirror of the
      // rpc.ts proxy redaction). Daemon user-actionable messages (insufficient
      // funds, orphaned transactions) still pass through.
      // Positive codes are daemon HTTP statuses (401/404 on bad credentials
      // carry the daemon URL in the message) - redact them too, not just 5xx.
      const transport = err.code === -32000 || err.code === -32001 || err.code >= 400;
      if (transport) console.error('[stake-trade]', items.map(i => i.action).join(','), err.message);
      return json({
        ok: false,
        outcome_unknown: transport,
        error: transport ? 'The wallet service is unavailable. Check activity before repeating this operation.' : err.message,
        code_consumed: true,
        completed: results.length,
      }, 502);
    }
    console.error('[stake-trade]', items.map(i => i.action).join(','), err);
    return json({ ok: false, error: 'Operation failed', outcome_unknown: true, code_consumed: true, completed: results.length }, 500);
  }
};
