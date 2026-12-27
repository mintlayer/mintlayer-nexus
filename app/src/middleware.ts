import '@/lib/settings-migration';
import '@/lib/telegram-bot';
import { defineMiddleware } from 'astro:middleware';
import {
  getSessionId,
  generateSessionToken,
  makeSessionCookieHeader,
  SESSION_COOKIE_NAME,
} from '@/lib/auth';
import { getPref } from '@/lib/prefs-db';
import { isForbiddenCrossSiteRequest } from '@/lib/csrf';
import { buildCsp } from '@/lib/csp';
import { renderedWalletId, walletReturnPath, withWalletRequest } from '@/lib/wallet-request';
import { isWalletNotOpenError, walletInfo } from '@/lib/wallet-rpc';

const PUBLIC_PATHS = new Set([
  '/login',
  // '/api/login' removed: the route does not exist (login POSTs to /login) and
  // leaving it public only widens the unauthenticated surface for no reason.
  '/api/passkey/auth-options',
  '/api/passkey/auth-verify',
]);
const PUBLIC_PREFIXES = ['/_astro/', '/favicon', '/_image'];

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // strict-origin-when-cross-origin (the browser default) rather than
  // no-referrer: Chrome 151+ elides the Origin header (sends `Origin: null`)
  // on form POSTs when the referrer policy strips referrers entirely, which
  // Astro's same-origin CSRF check then rejects with 403. Cross-origin
  // requests still carry only the origin - no path or query.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/**
 * Content-Security-Policy, rolled out report-only first.
 *
 * Built in lib/csp.ts: the connect-src list is derived from the bridge
 * SDK config (bridge API + its wss twin, indexer, CoinGecko) so the
 * policy follows operator overrides instead of drifting. Enforcement
 * roadmap: replace script-src 'unsafe-inline' with per-request nonces
 * (Astro inline scripts + is:inline blocks) before switching the header
 * to enforcing Content-Security-Policy. The plugin page renders plugin
 * content inside a sandboxed iframe (opaque origin), so the same policy
 * covers it without frame exemptions.
 */
const CSP_POLICY = buildCsp();

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = new URL(context.request.url);
  if (process.env.ML_RUNTIME === 'desktop' && context.request.headers.get('host') !== `localhost:${process.env.PORT}`) {
    return new Response('Unexpected desktop host', { status: 421 });
  }

  // Cross-site form protection, proxy-aware replacement for Astro's built-in
  // security.checkOrigin (disabled in astro.config.mjs): that check derives
  // the URL scheme from the socket, so behind the TLS-terminating caddy
  // gateway every form POST 403'd. Same pipeline coverage as the built-in
  // check (all routes, incl. /api/*). See lib/csrf.ts.
  if (isForbiddenCrossSiteRequest(context.request)) {
    const forbidden = new Response(
      `Cross-site ${context.request.method} form submissions are forbidden`,
      { status: 403 },
    );
    applySecurityHeaders(forbidden);
    return forbidden;
  }

  if (PUBLIC_PATHS.has(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) {
    const response = await next();
    applySecurityHeaders(response);
    return response;
  }

  const authConfigured = Boolean(getPref('auth.password_hash')) && Boolean(getPref('auth.totp_secret'));
  const cookieHeader = context.request.headers.get('cookie') ?? '';
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]+)`));
  const token = match?.[1] ?? '';

  const sessionVersion = getPref<number>('auth.session_version') ?? 0;
  const sessionId = authConfigured ? getSessionId(token, sessionVersion) : null;
  if (!sessionId) {
    if (pathname.startsWith('/api/')) {
      // fetch() follows 302s silently, so API consumers would read login
      // HTML as a 200 and report "Wallet service error (HTTP 200)" instead
      // of an expired session. Browsers navigating pages keep the redirect.
      return new Response(JSON.stringify({ error: 'session_expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const failedTarget = process.env.ML_RUNTIME === 'desktop' && pathname === '/'
      ? context.url.searchParams.get('switchFailed') : null;
    const nextParam = failedTarget === 'mainnet' || failedTarget === 'testnet'
      ? `?switchFailed=${failedTarget}` : pathname !== '/' || context.url.searchParams.has('account')
        ? `?next=${encodeURIComponent(walletReturnPath(context.url))}` : '';
    return new Response(null, {
      status: 302,
      headers: { Location: `/login${nextParam}` },
    });
  }

  if (!pathname.startsWith('/api/')) {
    Object.assign(context.locals, { walletId: renderedWalletId() });
  }
  const response = await withWalletRequest(context.request, { walletInfo, isWalletNotOpenError }, next, context.locals.walletId, context.locals);

  const contentType = response.headers.get('content-type') ?? '';
  const alreadySetsCookie = response.headers.has('Set-Cookie');
  // Rolling refresh: re-issue the token on every response so it never ages
  // out mid-session. The version is baked into the token we just verified;
  // a refreshed stale-version token only survives until the next request's
  // version check, so a version bump still invalidates the session cleanly.
  //
  // Re-read the version AFTER the page ran: a bump mid-request (password
  // change, logout-all) must not be rolled forward onto a stale token -
  // that would hand back a cookie for a revoked session and make the next
  // navigation fail after the page already said "Password updated".
  const sessionVersionNow = getPref<number>('auth.session_version') ?? 0;
  if (
    sessionVersionNow === sessionVersion &&
    !contentType.includes('text/event-stream') &&
    !alreadySetsCookie
  ) {
    const newToken = generateSessionToken(sessionVersion, sessionId);
    response.headers.set('Set-Cookie', makeSessionCookieHeader(newToken));
  }

  if (!contentType.includes('text/event-stream')) {
    applySecurityHeaders(response);
  }

  return response;
});

function applySecurityHeaders(response: Response): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(key)) {
      response.headers.set(key, value);
    }
  }
  // CSP: report-only by default, and CSP_ENABLED=true keeps it that way
  // for scripts: the policy still carries 'unsafe-inline' in script-src
  // (no nonce plumbing yet), so enforcing it today would change connect
  // behavior without containing any injected script.
  if (!response.headers.has('Content-Security-Policy-Report-Only')) {
    response.headers.set('Content-Security-Policy-Report-Only', CSP_POLICY);
  }
}
