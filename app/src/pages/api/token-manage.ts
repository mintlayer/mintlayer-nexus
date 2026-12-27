import type { APIRoute } from 'astro';
import { createHash } from 'node:crypto';
import { accountContext, requestAccount } from '@/lib/accounts';
import { tokenAccount } from '@/lib/token-account';
import { verifySelectedWallet, walletNetwork } from '@/lib/wallet-selection';
import { readFormWithinLimit, readJsonWithinLimit } from '@/lib/api-utils';
import { publishFile, withUploadSlot } from './ipfs-upload';
import { toHexField } from '@/lib/token-utils';
import { json } from '@/lib/api-utils';
import { rpcCall, walletInfo, WalletRpcError } from '@/lib/wallet-rpc';
import { requireStepUp, totpFromBody } from '@/lib/step-up';
import { isValidAmount } from '@/lib/validation';

/**
 * POST /api/token-manage - TOTP-gated token/NFT authority operations.
 *
 * Authority endpoint: issuing, minting, unminting, locking supply, freezing,
 * unfreezing, changing authority and changing metadata all mutate on-chain
 * token state (several irreversibly) and burn fees - they require a fresh TOTP
 * code (step-up) on top of the session cookie, exactly like /api/send. These
 * methods are intentionally absent from the browser/plugin RPC allowlist, so
 * this is the only path - a stolen session cookie alone cannot mint, freeze,
 * or reassign a token.
 *
 * Every action has a strict per-action parameter whitelist validated BEFORE
 * the TOTP code is burned, so knowable failures never consume a code.
 * The daemon remains the authoritative validator for chain-level semantics
 * (address checksums, supply math, freeze state).
 */

type Params = Record<string, unknown>;

const ACTIONS = new Set([
  'token_issue_new',
  'token_nft_issue_new',
  'token_mint',
  'token_unmint',
  'token_lock_supply',
  'token_freeze',
  'token_unfreeze',
  'token_change_authority',
  'token_change_metadata_uri',
]);

// Charset/length bounds for chain identifiers and addresses. The daemon
// validates semantics (checksum, network prefix); this only stops garbage
// before a code is burned.
const ID_RE = /^[a-z0-9]{10,120}$/i;
const HEX_RE = /^[0-9a-fA-F]*$/;
const TICKER_RE = /^[A-Za-z0-9]{1,5}$/;

function isStr(v: unknown, re: RegExp): boolean {
  return typeof v === 'string' && re.test(v);
}

function isObj(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Optional URI fields arrive either as '' (unset) or { hex: '...' }
function isHexField(v: unknown): boolean {
  return v === '' || v === null || (isObj(v) && isStr((v as Params).hex, HEX_RE));
}

function isAmountField(v: unknown): boolean {
  return isObj(v) && typeof (v as Params).decimal === 'string' &&
    isValidAmount((v as Params).decimal as string, 18);
}

function validateParams(action: string, p: Params): string | null {
  const opts = 'options' in p && p.options !== undefined ? (isObj(p.options) ? null : 'options must be an object') : null;
  if (opts) return opts;

  switch (action) {
    case 'token_issue_new': {
      if (!isStr(p.destination_address, ID_RE)) return 'destination_address is required';
      if (!isObj(p.metadata)) return 'metadata is required';
      const m = p.metadata as Params;
      if (!isStr(m.token_ticker, TICKER_RE)) return 'ticker must be 1-5 letters/digits';
      const d = m.number_of_decimals;
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 18) return 'number_of_decimals must be 0-18';
      if (!isHexField(m.metadata_uri)) return 'metadata_uri is invalid';
      if (typeof m.is_freezable !== 'boolean') return 'is_freezable must be a boolean';
      const supply = m.token_supply;
      if (supply !== undefined && supply !== null) {
        if (!isObj(supply)) return 'token_supply is invalid';
        const s = supply as Params;
        if (s.type === 'Fixed') {
          if (!isAmountField(s.content)) return 'token_supply amount is invalid';
        } else if (typeof s.type !== 'string') {
          return 'token_supply type is invalid';
        }
      }
      return null;
    }
    case 'token_nft_issue_new': {
      if (!isStr(p.destination_address, ID_RE)) return 'destination_address is required';
      if (!isObj(p.metadata)) return 'metadata is required';
      const m = p.metadata as Params;
      if (typeof m.media_hash !== 'string' || m.media_hash.length > 64) return 'media_hash is invalid';
      if (typeof m.name !== 'string' || m.name.length > 200) return 'name is invalid';
      if (m.description !== null && typeof m.description !== 'string') return 'description is invalid';
      // The daemon's TokenTicker constraint is 1-5 alphanumerics (the
      // fungible path enforces the same) - reject here pre-burn instead of
      // after a wasted code.
      if (m.ticker !== null && !isStr(m.ticker, TICKER_RE)) return 'ticker must be 1-5 letters/digits';
      if (m.creator !== null) return 'creator must be null';
      if (!isHexField(m.icon_uri) || !isHexField(m.media_uri) || !isHexField(m.additional_metadata_uri)) {
        return 'metadata URIs are invalid';
      }
      return null;
    }
    case 'token_mint': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      if (!isStr(p.address, ID_RE)) return 'address is required';
      if (!isAmountField(p.amount)) return 'amount is invalid';
      return null;
    }
    case 'token_unmint': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      if (!isAmountField(p.amount)) return 'amount is invalid';
      return null;
    }
    case 'token_lock_supply': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      return null;
    }
    case 'token_freeze': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      if (typeof p.is_unfreezable !== 'boolean') return 'is_unfreezable must be a boolean';
      return null;
    }
    case 'token_unfreeze': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      return null;
    }
    case 'token_change_authority': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      if (!isStr(p.address, ID_RE)) return 'address is required';
      return null;
    }
    case 'token_change_metadata_uri': {
      if (!isStr(p.token_id, ID_RE)) return 'token_id is required';
      if (!isHexField(p.metadata_uri)) return 'metadata_uri is invalid';
      return null;
    }
    default:
      return 'Unknown action';
  }
}

async function pin(file: File) {
  const response = await publishFile(file);
  const published = await response.json() as { ok?: boolean; url?: string };
  if (!response.ok || !published.ok || !published.url?.startsWith('ipfs://')) throw new Error('Pin failed');
  return published.url;
}

async function publishMetadata(form: FormData, metadata: Params, fungible: boolean) {
  if (fungible && form.has('token_name')) {
    const logo = form.get('logo');
    const image = logo instanceof File ? await pin(logo) : undefined;
    const doc = { name: form.get('token_name'), description: form.get('token_description') ?? '',
      symbol: metadata.token_ticker, decimals: metadata.number_of_decimals, image };
    const file = new File([JSON.stringify(doc)], 'metadata.json', { type: 'application/json' });
    metadata.metadata_uri = toHexField(await pin(file));
    return;
  }
  const fields = fungible ? ['metadata_uri'] : ['media_uri', 'icon_uri', 'additional_metadata_uri'];
  for (const field of fields) {
    const file = form.get(field);
    if (file instanceof File) metadata[field] = toHexField(await pin(file));
  }
}

export const POST: APIRoute = async ({ request, clientAddress, locals }) => {
  const account = tokenAccount(locals);
  if (account === null) return json({ ok: false, error: 'Select a valid wallet account.' }, 409);
  if (request.headers.get('content-type')?.startsWith('multipart/form-data')) {
    return withUploadSlot(async () => {
      const form = await readFormWithinLimit(request, 50 * 1024 * 1024 + 128 * 1024);
      if (!form) return json({ ok: false, error: 'Invalid or oversized token upload (50 MB total).' }, 413);
      return handleOperation(request, account, clientAddress, form);
    });
  }
  return handleOperation(request, account, clientAddress);
};

async function handleOperation(request: Request, account: number, clientAddress?: string, form?: FormData) {
  let action = '';
  let params: Params = {};
  let body: Record<string, unknown> = {};
  try {
    body = form ? JSON.parse(String(form.get('operation'))) : await readJsonWithinLimit<Record<string, unknown>>(request, 128 * 1024) ?? {};
    if (typeof body.action === 'string') action = body.action;
    if (form && (!['token_issue_new', 'token_nft_issue_new'].includes(action) || form.get('publish') !== 'yes')) {
      return json({ ok: false, error: 'Confirm public token publication.' }, 400);
    }
    if (form && action === 'token_issue_new') {
      const easy = typeof form.get('token_name') === 'string';
      const expert = form.get('metadata_uri') instanceof File;
      if (easy === expert || (expert && form.has('logo')) || form.get('token_description') instanceof File) {
        return json({ ok: false, error: 'Choose a single token metadata source.' }, 400);
      }
    }
    if (isObj(body.params)) params = body.params as Params;
  } catch {
    return json({ ok: false, error: 'Invalid request body' }, 400);
  }

  if (!ACTIONS.has(action)) {
    return json({ ok: false, error: 'Unknown action' }, 400);
  }

  // Validate BEFORE burning the code: a knowable 400 must not cost the user
  // their authenticator code (same ordering as the bridge intent endpoint).
  const lock = action === 'token_lock_supply';
  if (params[lock ? 'account_index' : 'account'] !== account || (lock ? 'account' : 'account_index') in params ||
      'account' in body || 'account_index' in body || form?.has('account') || form?.has('account_index') ||
      (form && form.getAll('operation').length !== 1)) {
    return json({ ok: false, error: 'Token operation must specify only the selected account.' }, 400);
  }
  const invalid = validateParams(action, params);
  if (invalid) {
    return json({ ok: false, error: invalid }, 400);
  }

  const media = form?.get('media_uri');
  if (action === 'token_nft_issue_new' && media instanceof File) {
    const digest = createHash('sha256').update(new Uint8Array(await media.arrayBuffer())).digest('hex');
    if ((params.metadata as Params).media_hash !== digest) {
      return json({ ok: false, error: 'Media digest does not match the selected file. Select the file again.' }, 400);
    }
  }
  const stepUp = requireStepUp(totpFromBody(body), request, clientAddress as string | undefined);
  if (!stepUp.ok) {
    return json({ ok: false, error: stepUp.error }, stepUp.status);
  }

  // Pin only after authorizing this exact mint. Do not retry uploads or the
  // wallet call if the response is lost.
  if (form) {
    try {
      await publishMetadata(form, params.metadata as Params, action === 'token_issue_new');
    } catch {
      return json({ ok: false, code_consumed: true, error: 'Publication failed. No mint was submitted; some files may already be public.' }, 422);
    }
    // Provider calls can take minutes. The local lease cannot exclude a
    // separate daemon client opening a different wallet during publication.
    try {
      const verified = await verifySelectedWallet(request.headers.get('X-Nexus-Wallet'), walletInfo);
      const context = accountContext(verified, walletNetwork(), new URLSearchParams());
      if (requestAccount(context, request.headers) !== account) throw new Error('Account unavailable');
    } catch {
      return json({ ok: false, code_consumed: true, error: 'Wallet or account could not be confirmed. Files may be public, but no mint was submitted.' }, 409);
    }
  }
  try {
    const result = await rpcCall<Record<string, unknown>>(action, params);
    return json({ ok: true, result });
  } catch (err) {
    // Step-up already ran: the TOTP code is burned even though nothing was
    // submitted. Flag it so the UI can ask for a FRESH code instead of the
    // user silently retrying the dead one.
    if (err instanceof WalletRpcError) {
      // Transport-class failures (-32000/-32001/5xx) carry the daemon URL in
      // their message - never forward those to the browser (mirror of the
      // rpc.ts proxy redaction). Daemon user-actionable messages still pass
      // through.
      // Positive codes are daemon HTTP statuses (401/404 on bad credentials
      // carry the daemon URL in the message) - redact them too, not just 5xx.
      const transport = err.code === -32000 || err.code === -32001 || err.code >= 400;
      if (transport) console.error('[token-manage]', action, err.message);
      return json({
        ok: false,
        outcome_unknown: transport,
        error: transport ? 'The wallet service is unavailable. Check activity before repeating this operation.' : err.message,
        code_consumed: true,
      }, 502);
    }
    console.error('[token-manage]', action, err);
    return json({ ok: false, error: 'Token operation failed', outcome_unknown: true, code_consumed: true }, 500);
  }
};
