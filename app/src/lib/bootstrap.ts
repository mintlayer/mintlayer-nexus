import { randomUUID } from 'node:crypto';
import { generateTotpSecret, hashPassword, setupCodeMatches, verifyTOTP } from '@/lib/auth';
import { isDesktopRuntime } from '@/lib/paths';
import { deletePref, getPref, getStringPref, setPref, withPrefsTransaction } from '@/lib/prefs-db';

export const BOOTSTRAP_TTL_MS = 15 * 60 * 1000;
export const BOOTSTRAP_COOKIE = 'auth_boot';

function isConfigured(): boolean {
  return Boolean(getStringPref('auth.password_hash') && getStringPref('auth.totp_secret'));
}

function clearPending(): void {
  deletePref('auth.password_pending');
  deletePref('auth.totp_secret_pending');
  deletePref('auth.bootstrap_token');
  deletePref('auth.bootstrap_staged_at');
}

function readPendingBootstrap() {
  const token = getStringPref('auth.bootstrap_token');
  const hash = getStringPref('auth.password_pending');
  const secret = getStringPref('auth.totp_secret_pending');
  const age = Date.now() - (getPref<number>('auth.bootstrap_staged_at') ?? 0);
  if (!token.startsWith('v2.') || !hash || !secret || age < 0 || age >= BOOTSTRAP_TTL_MS) return null;
  return { token, hash, secret };
}

export function pendingBootstrap() {
  return withPrefsTransaction(readPendingBootstrap);
}

export async function stageBootstrap(password: string, code: unknown): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const desktop = isDesktopRuntime();
  const allowed = desktop
    ? process.uptime() < BOOTSTRAP_TTL_MS / 1000 && typeof code === 'string' && code.length === 64 && code === process.env.ML_ENROLLMENT_GRANT
    : setupCodeMatches(code);
  if (!allowed) {
    return { ok: false, error: desktop ? 'Complete setup in the Nexus desktop window. If it has been open for more than 15 minutes, quit Nexus and reopen it.' : 'Invalid setup code. See the first-time setup instructions.' };
  }
  const hash = await hashPassword(password);
  return withPrefsTransaction(() => {
    if (isConfigured() || readPendingBootstrap()) return { ok: false, error: 'Setup state changed. Reload and try again.' };
    const token = `v2.${randomUUID()}`;
    setPref('auth.password_pending', hash);
    setPref('auth.totp_secret_pending', generateTotpSecret());
    setPref('auth.bootstrap_token', token);
    setPref('auth.bootstrap_staged_at', Date.now());
    return { ok: true, token };
  });
}

export function restartBootstrap(token: string): boolean {
  return withPrefsTransaction(() => {
    if (isConfigured()) return false;
    const pending = readPendingBootstrap();
    if (!pending) return false;
    if (!token || pending.token !== token) return false;
    clearPending();
    return true;
  });
}

export function finishBootstrap(token: string, code: string): number | null {
  return withPrefsTransaction(() => {
    const pending = readPendingBootstrap();
    if (isConfigured() || !pending || pending.token !== token || !verifyTOTP(code, pending.secret)) return null;
    const version = (getPref<number>('auth.session_version') ?? 0) + 1;
    setPref('auth.password_hash', pending.hash);
    setPref('auth.totp_secret', pending.secret);
    setPref('auth.session_version', version);
    if (isDesktopRuntime()) delete process.env.ML_ENROLLMENT_GRANT;
    clearPending();
    return version;
  });
}
