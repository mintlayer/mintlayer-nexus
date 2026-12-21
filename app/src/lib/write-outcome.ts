/** A missing response does not imply the daemon rejected a write. */
export const UNKNOWN_WRITE = 'Submission status unknown. Check wallet history and pending transactions before trying again. Repeating this action could duplicate it.';

export function expiredWriteSession(res: Response, error?: string) {
  if (!res.redirected && !(res.status === 401 && (error === 'session_expired' ||
    !res.headers.get('content-type')?.includes('application/json')))) return null;
  window.setTimeout(() => window.location.assign('/login'), 800);
  return { ok: false as const, error: 'Your session expired - redirecting to login…', status: 401, sessionExpired: true };
}

export function unknownWrite(status: number, completed?: number) {
  return { ok: false as const, status, code_consumed: true, outcome_unknown: true,
    error: completed ? `${completed} earlier operation(s) succeeded. ${UNKNOWN_WRITE}` : UNKNOWN_WRITE,
    ...(completed === undefined ? {} : { completed }) };
}
