import { randomUUID } from 'node:crypto';
import { parseCookie, stringifySetCookie } from 'cookie';
import { accountContext, accountPath, accountTarget, AccountUnavailable, type AccountContext } from './accounts';
import { readFormWithinLimit } from './api-utils';
import { cookieSecureAttr } from './auth';
import { requireStepUp, TOTP_ERRORS } from './step-up';
import { rpcCall, walletInfo, WalletRpcError } from './wallet-rpc';
import { walletNetwork, withDisplayedWallet } from './wallet-selection';

export const ACCOUNT_NAME_LIMIT = 64;
const path = '/management/accounts';
const noStore = { 'Cache-Control': 'no-store' };
const messages = {
  created: 'Created.', renamed: 'Renamed.', cleared: 'Name cleared.',
  empty: 'The last account needs confirmed transaction history first. Use a fresh code when ready.',
  rejected: 'The wallet rejected the change. Check the wallet and use a fresh code before trying again.',
  unknown: 'Outcome unknown. Check the account list in the original wallet before trying again. Use a fresh authenticator code.',
  limited: 'Too many requests. Try again in a minute.',
  unconfigured: 'Configure two-factor authentication first.',
  ...TOTP_ERRORS,
};
type Outcome = keyof typeof messages;

// Keep names, codes and wallet identity out of the redirect URL. A different tab's
// result must not confirm this submission, even if the same wallet is still open.
function redirect(context: AccountContext, index: number, outcome: Outcome) {
  const id = randomUUID();
  const { walletId, network, scope } = context;
  const cookie = stringifySetCookie('account_result', JSON.stringify({ id, walletId, network, index, outcome }), {
    path, httpOnly: true, secure: !!cookieSecureAttr(), sameSite: 'strict', maxAge: 120,
  });
  return new Response(null, { status: 303, headers: {
    ...noStore, 'Set-Cookie': cookie, Location: accountPath(`${path}?result=${id}`, scope),
  } });
}

export function accountNotice(request: Request, context: AccountContext): { message: string; success: boolean } | null {
  const id = new URL(request.url).searchParams.get('result');
  if (!id) return null;
  try {
    const result = JSON.parse(parseCookie(request.headers.get('cookie') ?? '').account_result ?? 'null');
    if (result?.id === id && result.walletId === context.walletId && result.network === context.network &&
        Number.isSafeInteger(result.index) && result.index >= 0 && result.index <= context.accounts.length &&
        typeof result.outcome === 'string' && Object.prototype.hasOwnProperty.call(messages, result.outcome)) {
      const outcome = result.outcome as Outcome;
      const success = outcome === 'created' || outcome === 'renamed' || outcome === 'cleared';
      if (!success || context.accounts[result.index]) {
        return { message: `Account ${result.index}: ${messages[outcome]}`, success };
      }
    }
  } catch { /* Missing or malformed result: never infer success from the URL. */ }
  return { message: messages.unknown, success: false };
}

export async function postAccountManagement(request: Request, clientAddress?: string): Promise<Response> {
  const invalid = () => new Response('Invalid account form. Return to account management and review the details.', { status: 400, headers: noStore });
  const conflict = () => new Response('Wallet or accounts changed. Reopen account management before continuing.', { status: 409, headers: noStore });
  const form = await readFormWithinLimit(request, 8192);
  if (!form) return invalid();
  const action = form.get('action');
  if (action !== 'rename' && action !== 'create') return invalid();
  const fields = ['action', 'wallet_id', 'network', 'name', 'totp_code', action === 'rename' ? 'account' : 'account_count'];
  let fieldCount = 0;
  form.forEach(() => fieldCount++);
  if (fieldCount !== fields.length || fields.some(key => typeof form.get(key) !== 'string')) return invalid();
  const rawName = form.get('name') as string;
  if (rawName.length > ACCOUNT_NAME_LIMIT || /[\p{Cc}\p{Bidi_Control}]/u.test(rawName)) return invalid();
  const name = rawName.trim() || null;

  return withDisplayedWallet(form.get('wallet_id'), walletInfo, async (_, verified) => {
    let context: AccountContext;
    try {
      context = accountContext(verified, walletNetwork(), new URL(request.url).searchParams);
    } catch (error) {
      if (error instanceof AccountUnavailable) return conflict();
      throw error;
    }
    if (form.get('network') !== context.network) return conflict();
    // Management lists every row. The incoming scope is only the return view.
    const index = action === 'create' ? context.accounts.length : accountTarget({ ...context, scope: 'all' }, {
      walletId: form.get('wallet_id'), network: form.get('network'), account: form.get('account'),
    });
    if (index === null || (action === 'create' && form.get('account_count') !== String(index))) return conflict();

    const finish = (outcome: Outcome) => redirect(context, index, outcome);
    const step = requireStepUp(form.get('totp_code'), request, clientAddress);
    if (!step.ok) {
      if (step.status === 429) return finish('limited');
      if (step.status === 409) return finish('unconfigured');
      return finish(step.error === TOTP_ERRORS.locked ? 'locked' : step.error === TOTP_ERRORS.used ? 'used' : 'invalid');
    }
    try {
      const result = await rpcCall<{ account: number; name: string | null }>(
        action === 'create' ? 'account_create' : 'account_rename', action === 'create' ? { name } : { account: index, name },
      );
      if (result?.account !== index || result.name !== name) return finish('unknown');
      return finish(action === 'create' ? 'created' : name === null ? 'cleared' : 'renamed');
    } catch (error) {
      if (!(error instanceof WalletRpcError) || !Number.isInteger(error.code) ||
          error.code === -32000 || error.code === -32001 || error.code >= 400) return finish('unknown');
      if (action === 'create' && /EmptyLastAccount|last account is still empty/i.test(error.message)) return finish('empty');
      return finish('rejected');
    }
  });
}
