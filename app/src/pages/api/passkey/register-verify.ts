import type { APIRoute } from 'astro';
import { verifyRegistrationResponse } from '@simplewebauthn/server';
import type { RegistrationResponseJSON, AuthenticatorTransport } from '@simplewebauthn/server';
import {
  getCredentials,
  saveCredentials,
  consumeChallengeFromRequest,
  getEnrollmentBinding,
  getRpId,
  getOrigin,
  isValidRpId,
  clearChallengeCookieHeader,
  type StoredCredential,
} from '@/lib/passkey';
import { json, PASSKEY_BODY_LIMIT, readJsonWithinLimit } from '@/lib/api-utils';
import { withPrefsTransaction } from '@/lib/prefs-db';

export const POST: APIRoute = async ({ request }) => {
  const rpId = getRpId(request);
  const origin = getOrigin(request);

  if (!isValidRpId(rpId)) {
    return json({ error: 'Passkeys require a DNS hostname.' }, 400);
  }

  const binding = getEnrollmentBinding(request);
  if (!binding) return json({ error: 'Sign in again to enroll a passkey.' }, 401);
  const expectedChallenge = consumeChallengeFromRequest(request, 'registration', binding);

  if (!expectedChallenge) {
    return json({ error: 'Challenge expired or missing. Please try again.' }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  // Registration challenges already carry the successful 2FA confirmation
  // for this session. Authentication challenges cannot be used here.
  const body = await readJsonWithinLimit<RegistrationResponseJSON & { name?: string }>(request, PASSKEY_BODY_LIMIT);
  if (!body || typeof body !== 'object') {
    return json({ error: 'Invalid request body.' }, 400);
  }

  const credentialName =
    (typeof body.name === 'string' ? body.name : 'Passkey').slice(0, 64).trim() || 'Passkey';

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
    });
  } catch (err) {
    return json({ error: `Verification failed: ${(err as Error).message}` }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  if (!verification.verified || !verification.registrationInfo) {
    return json({ error: 'Registration not verified.' }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  const { credential } = verification.registrationInfo;
  const newCredential: StoredCredential = {
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    name: credentialName,
    createdAt: Date.now(),
    // Remember how this key connects (usb/nfc/ble/internal/hybrid/cable)
    // so auth-options can advertise it; hardcoding a subset here used to
    // make enrolled USB/NFC keys unlistable at sign-in. Unknown future
    // transport names are filtered out so the stored value stays a plain
    // AuthenticatorTransport[].
    transports: credential.transports?.filter(
      (t): t is AuthenticatorTransport =>
        ['usb', 'nfc', 'ble', 'internal', 'hybrid'].includes(t),
    ),
  };
  const saved = withPrefsTransaction(() => {
    if (getEnrollmentBinding(request) !== binding) return false;
    saveCredentials([...getCredentials(), newCredential]);
    return true;
  });
  if (!saved) return json({ error: 'Sign in again to enroll a passkey.' }, 401, {
    'Set-Cookie': clearChallengeCookieHeader(),
  });

  return json({ ok: true }, 200, {
    'Set-Cookie': clearChallengeCookieHeader(),
  });
};
