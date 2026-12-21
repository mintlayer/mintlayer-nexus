import { generateTotpSecret, getRequestSessionId, verifyTOTP } from './auth';
import { getPref, getStringPref, setPref, deletePref, withPrefsTransaction } from './prefs-db';
import { verifyAndBurnTotpCode } from './step-up';

const PENDING = 'auth.totp_rotation';
type Pending = { session: string; version: number; secret: string; expires: number; attempts: number };
const enrollment = (secret: string) => ({ secret, uri: `otpauth://totp/Mintlayer%20Nexus?secret=${secret}&issuer=Mintlayer` });
type Result = { ok: false; status: number; error: string; retry?: ReturnType<typeof enrollment> }
  | { ok: true; pending: true; secret: string; uri: string }
  | { ok: true; pending: false };

/** A staged replacement never changes the active authenticator. Only its
 * initiating session may complete the rotation, within five minutes. */
export function rotateTotp(request: Request, ip: string, code: string, confirming: boolean): Result {
  return withPrefsTransaction<Result>(() => {
    const current = getStringPref('auth.totp_secret');
    if (!current) return { ok: false, status: 400, error: '2FA not configured' };
    const version = getPref<number>('auth.session_version') ?? 0;
    const session = getRequestSessionId(request, version);
    if (!session) return { ok: false, status: 401, error: 'Session expired. Sign in again.' };
    if (!confirming) {
      const checked = verifyAndBurnTotpCode(code, current, ip);
      if (!checked.ok) return { ok: false, status: 401, error: checked.error };
      const secret = generateTotpSecret();
      setPref<Pending>(PENDING, { session, version, secret, expires: Date.now() + 300_000, attempts: 0 });
      return { ok: true, pending: true, ...enrollment(secret) };
    }
    const staged = getPref<Pending>(PENDING);
    if (!staged || staged.version !== version || staged.session !== session || staged.expires <= Date.now()) {
      return { ok: false, status: 409, error: 'No active replacement for this session. Start the reset again.' };
    }
    if (!verifyTOTP(code.trim(), staged.secret)) {
      if (++staged.attempts >= 5) {
        deletePref(PENDING);
        return { ok: false, status: 401, error: 'Too many attempts. Start again with your current authenticator.' };
      }
      setPref(PENDING, staged);
      return { ok: false, status: 401, retry: enrollment(staged.secret), error: 'Invalid replacement code. Try another code from the new authenticator.' };
    }
    setPref('auth.totp_secret', staged.secret);
    setPref('auth.session_version', version + 1);
    deletePref(PENDING);
    return { ok: true, pending: false };
  });
}
