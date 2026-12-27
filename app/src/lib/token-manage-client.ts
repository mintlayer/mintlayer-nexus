import { walletHeaders } from './wallet-client';
import { expiredWriteSession, unknownWrite } from './write-outcome';

/**
 * Browser-side helper for the TOTP-gated /api/token-manage endpoint.
 *
 * Every token-authority action (issue/mint/unmint/lock/freeze/change) burns a
 * 2FA code, so failures must tell the user whether their code was consumed
 * (code_consumed) and whether they need to sign in again (sessionExpired) -
 * same contract as the send/bridge flows.
 */

export type TokenManageSuccess = { ok: true; result: Record<string, unknown> };

export type TokenManageFailure = {
  ok: false;
  error: string;
  status: number;
  code_consumed?: boolean;
  outcome_unknown?: boolean;
  sessionExpired?: boolean;
};

export type TokenManageResponse = TokenManageSuccess | TokenManageFailure;

export async function tokenManage(
  action: string,
  params: Record<string, unknown>,
  totpCode: string,
  publication?: FormData,
): Promise<TokenManageResponse> {
  const headers = walletHeaders(action === 'token_lock_supply' ? params.account_index : params.account);
  const operation = JSON.stringify({ action, params, totp_code: totpCode });
  if (publication) {
    publication.set('operation', operation);
    publication.set('publish', 'yes');
  }
  let res: Response;
  try {
    res = await fetch('/api/token-manage', {
      method: 'POST',
      headers: publication ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: publication ?? operation,
    });
  } catch {
    return unknownWrite(0);
  }

  let data: { ok?: boolean; result?: Record<string, unknown>; error?: string | { message?: string }; code_consumed?: boolean; outcome_unknown?: boolean } | null = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
  const expired = expiredWriteSession(res, message);
  if (expired) return expired;
  if (typeof data?.ok !== 'boolean' || data.outcome_unknown || (res.status >= 500 && !data.code_consumed)) {
    return unknownWrite(res.status);
  }

  if (data.ok) {
    return { ok: true, result: data.result ?? {} };
  }

  return {
    ok: false,
    error: message ?? `Token operation failed (HTTP ${res.status}).`,
    status: res.status,
    code_consumed: data.code_consumed === true,
  };
}
