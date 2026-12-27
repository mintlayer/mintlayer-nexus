import { walletHeaders } from './wallet-client';
import { expiredWriteSession, unknownWrite } from './write-outcome';

/**
 * Browser-side helper for the TOTP-gated /api/stake-trade endpoint.
 *
 * Staking, pool and order actions burn a 2FA code, so failures must tell the
 * user whether their code was consumed (code_consumed) and whether they need
 * to sign in again (sessionExpired) - same contract as the send/bridge/token
 * flows. Accepts a single action or a small ordered batch (one burn total).
 */

export type StakeAction = { action: string; params: Record<string, unknown> };

export type StakeTradeSuccess = { ok: true; results: Record<string, unknown>[] };

export type StakeTradeFailure = {
  ok: false;
  error: string;
  status: number;
  code_consumed?: boolean;
  outcome_unknown?: boolean;
  completed?: number;
  sessionExpired?: boolean;
};

export type StakeTradeResponse = StakeTradeSuccess | StakeTradeFailure;

export async function stakeTrade(
  actions: StakeAction | StakeAction[],
  totpCode: string,
): Promise<StakeTradeResponse> {
  const batch = Array.isArray(actions) ? actions : [actions];
  let res: Response;
  try {
    res = await fetch('/api/stake-trade', {
      method: 'POST',
      headers: { ...walletHeaders(batch[0]?.params.account), 'Content-Type': 'application/json' },
      body: JSON.stringify({ actions: batch, totp_code: totpCode }),
    });
  } catch {
    return unknownWrite(0);
  }

  let data: {
    ok?: boolean;
    results?: Record<string, unknown>[];
    error?: string;
    code_consumed?: boolean;
    outcome_unknown?: boolean;
    completed?: number;
  } | null = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  const expired = expiredWriteSession(res, data?.error);
  if (expired) return expired;
  if (typeof data?.ok !== 'boolean' || data.outcome_unknown || (res.status >= 500 && !data.code_consumed)) {
    return unknownWrite(res.status, data?.completed);
  }

  if (data.ok) {
    return { ok: true, results: data.results ?? [] };
  }

  return {
    ok: false,
    error: data.error ?? `Operation failed (HTTP ${res.status}).`,
    status: res.status,
    code_consumed: data.code_consumed === true,
    completed: typeof data.completed === 'number' ? data.completed : undefined,
  };
}
