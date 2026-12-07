import type { APIRoute } from 'astro';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import {
  getCredentials,
  saveCredentials,
  consumeChallengeFromRequest,
  getRpId,
  getOrigin,
  isValidRpId,
  clearChallengeCookieHeader,
} from '@/lib/passkey';
import { generateSessionToken, makeSessionCookieHeader } from '@/lib/auth';
import { getPref, withPrefsTransaction } from '@/lib/prefs-db';
import { json, readJsonWithinLimit, PASSKEY_BODY_LIMIT } from '@/lib/api-utils';
import { checkRpcRateLimit, getClientAddress } from '@/lib/auth';

export const POST: APIRoute = async ({ request, clientAddress }) => {
  // Pre-auth route: WebAuthn verification is CPU-heavy; throttle per IP.
  if (!checkRpcRateLimit(getClientAddress(request, clientAddress))) {
    return json({ error: 'Too many requests. Please slow down.' }, 429);
  }

  const rpId = getRpId(request);
  const origin = getOrigin(request);

  if (!isValidRpId(rpId)) {
    return json({ error: 'Passkeys require a DNS hostname.' }, 400);
  }

  const sessionVersion = getPref<number>('auth.session_version') ?? 0;
  const expectedChallenge = consumeChallengeFromRequest(request, 'authentication');

  if (!expectedChallenge) {
    return json({ error: 'Challenge expired or missing. Please try again.' }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  // Capped before parse: this endpoint is public and request.json()
  // buffers the whole body.
  const parsed = await readJsonWithinLimit<AuthenticationResponseJSON>(request, PASSKEY_BODY_LIMIT);
  if (!parsed || typeof parsed !== 'object') {
    return json({ error: 'Invalid request body.' }, 400);
  }
  const body: AuthenticationResponseJSON = parsed;
  // request.json() parses successfully for JSON literals like `null`; the
  // property reads below need a real object.
  if (body == null || typeof body !== 'object') {
    return json({ error: 'Invalid request body.' }, 400);
  }

  const storedCred = getCredentials().find((c) => c.id === body.id);

  if (!storedCred) {
    return json({ error: 'Passkey not registered.' }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      credential: {
        id: storedCred.id,
        publicKey: Buffer.from(storedCred.publicKey, 'base64url'),
        counter: storedCred.counter,
        ...(storedCred.transports ? { transports: storedCred.transports } : {}),
      },
    });
  } catch (err) {
    return json({ error: `Verification failed: ${(err as Error).message}` }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  if (!verification.verified) {
    return json({ error: 'Authentication not verified.' }, 400, {
      'Set-Cookie': clearChallengeCookieHeader(),
    });
  }

  // Only update the verified credential, and never restore a credential
  // removed while verification was running.
  const { newCounter } = verification.authenticationInfo;
  const saved = withPrefsTransaction(() => {
    if ((getPref<number>('auth.session_version') ?? 0) !== sessionVersion) return false;
    const credentials = getCredentials();
    const current = credentials.find(c => c.id === storedCred.id);
    if (!current || current.createdAt !== storedCred.createdAt || current.publicKey !== storedCred.publicKey || current.counter !== storedCred.counter) return false;
    saveCredentials(credentials.map(c => c === current ? { ...c, counter: newCounter } : c));
    return true;
  });
  if (!saved) return json({ error: 'Authentication state changed. Please try again.' }, 401, {
    'Set-Cookie': clearChallengeCookieHeader(),
  });
  const sessionToken = generateSessionToken(sessionVersion);

  const headers = new Headers({ 'Content-Type': 'application/json' });
  headers.append('Set-Cookie', makeSessionCookieHeader(sessionToken));
  headers.append('Set-Cookie', clearChallengeCookieHeader());

  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
};
