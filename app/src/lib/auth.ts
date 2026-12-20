/**
 * auth.ts - Browser-level authentication utilities.
 *
 * All cryptographic operations use Node's built-in `crypto` module only -
 * no additional npm dependencies.
 *
 * Exports:
 *  - hashPassword / verifyPassword  - PBKDF2-SHA512
 *  - generateSessionToken / verifySessionToken  - HMAC-SHA256 signed cookie tokens
 *  - verifyTOTP  - RFC 6238 TOTP (Google Authenticator compatible)
 *  - checkLoginRateLimit / recordLoginFailure  - in-memory brute-force protection
 *  - checkRpcRateLimit  - in-memory API rate limiting
 *  - Cookie header helpers
 */

import crypto from 'node:crypto';
import { isDesktopRuntime } from './paths';

// ── Session constants ──────────────────────────────────────────────────────────

export const SESSION_COOKIE_NAME = 'session';
const SESSION_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

/**
 * WebKit (WebKit2GTK on Linux Tauri, WKWebView/Safari on macOS Tauri) rejects
 * `Secure` cookies over plain `http://localhost` / `http://127.0.0.1` (WebKit
 * bug 232088). In desktop mode the server binds strictly to `127.0.0.1` (never
 * LAN-exposed), so omit `; Secure` unless TLS is explicitly enabled; keep
 * `; Secure` unconditionally in Docker/server deployments.
 */
export function cookieSecureAttr(): string {
  if (isDesktopRuntime() && process.env.WEB_GUI_TLS !== 'true') {
    return '';
  }
  return '; Secure';
}

export function makeSessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict${cookieSecureAttr()}; Max-Age=1800`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict${cookieSecureAttr()}; Max-Age=0`;
}

// ── Session secret guard ───────────────────────────────────────────────────────

function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      'SESSION_SECRET env var is missing or too short (min 32 chars). Run init.sh to configure authentication.',
    );
  }
  return secret;
}

// ── Password - PBKDF2-SHA512 ───────────────────────────────────────────────────
// Stored format: "pbkdf2:sha512:<iterations>:<salt_hex>:<key_hex>"
// The iteration count is part of the stored string, so hashes created with
// older settings keep verifying while new hashes use the current guidance.

/** OWASP guidance for PBKDF2-SHA512 (>= 210k). Raised from 100k. */
export const PBKDF2_ITERATIONS = 210_000;

export async function hashPassword(plain: string): Promise<string> {
  const salt = crypto.randomBytes(32).toString('hex');
  const key = await pbkdf2(plain, salt, PBKDF2_ITERATIONS, 64, 'sha512');
  return `pbkdf2:sha512:${PBKDF2_ITERATIONS}:${salt}:${key.toString('hex')}`;
}

/**
 * True when a stored hash uses fewer iterations than the current guidance.
 * Callers can rehash-on-login (after a successful verify) to upgrade old
 * hashes transparently.
 */
export function passwordNeedsRehash(stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[2], 10);
  return isNaN(iterations) || iterations < PBKDF2_ITERATIONS;
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2') return false;
  const [, digest, iterStr, salt, expectedHex] = parts;
  const iterations = parseInt(iterStr, 10);
  if (!digest || !salt || !expectedHex || isNaN(iterations)) return false;
  // Odd-length expectedHex gives a fractional keylen (RangeError inside
  // pbkdf2) and absurd iteration counts pin CPU; both mean a corrupt stored
  // hash, so fail closed instead of throwing on the login path.
  const keylen = expectedHex.length / 2;
  if (!Number.isInteger(keylen) || keylen < 1 || keylen > 512) return false;
  if (iterations < 1 || iterations > 10_000_000) return false;

  const key = await pbkdf2(plain, salt, iterations, keylen, digest);
  const expected = Buffer.from(expectedHex, 'hex');
  if (key.length !== expected.length) return false;
  return crypto.timingSafeEqual(key, expected);
}

function pbkdf2(
  password: string,
  salt: string,
  iterations: number,
  keylen: number,
  digest: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, iterations, keylen, digest, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

// ── Session token - HMAC-SHA256 ────────────────────────────────────────────────
// Token format: "<timestamp_ms>.<version>.<session_id>.<hmac_sha256_hex>".
export function generateSessionToken(version = 0, sessionId = crypto.randomBytes(16).toString('hex')): string {
  const payload = `${Date.now()}.${version}.${sessionId}`;
  const signature = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

export function getSessionId(token: string, version = 0): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 && parts.length !== 4) return null;
  const signature = parts.pop()!;
  const [timestamp, tokenVersion, sessionId] = parts;
  if (!/^\d+$/.test(timestamp) || tokenVersion !== String(version) || !/^[a-f0-9]{64}$/.test(signature)) return null;
  if (sessionId !== undefined && !/^[a-f0-9]{32}$/.test(sessionId)) return null;
  const age = Date.now() - Number(timestamp);
  if (age < 0 || age > SESSION_MAX_AGE_MS) return null;
  try {
    const expected = crypto.createHmac('sha256', getSessionSecret()).update(parts.join('.')).digest();
    if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), expected)) return null;
    // A valid legacy cookie keeps a stable identity when renewed in the new format.
    return sessionId ?? expected.subarray(0, 16).toString('hex');
  } catch {
    return null;
  }
}

export function verifySessionToken(token: string, version = 0): boolean {
  return getSessionId(token, version) !== null;
}

export function getRequestSessionId(request: Request, version: number): string | null {
  const cookie = request.headers.get('cookie') ?? '';
  const token = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]+)`))?.[1] ?? '';
  return getSessionId(token, version);
}

export function setupCodeMatches(value: unknown): boolean {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value.trim())) return false;
  try {
    const expected = crypto.createHmac('sha256', getSessionSecret()).update('mintlayer-nexus:setup:v1').digest();
    return crypto.timingSafeEqual(Buffer.from(value.trim(), 'hex'), expected);
  } catch {
    return false;
  }
}

// ── TOTP - RFC 6238 ────────────────────────────────────────────────────────────

function decodeBase32(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const str = input.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of str) {
    const idx = alphabet.indexOf(char);
    if (idx === -1) continue; // skip invalid chars gracefully
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function hotpCode(key: Buffer, counter: bigint): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000;
  return code.toString().padStart(6, '0');
}

export function verifyTOTP(code: string, secret: string, now = Date.now()): boolean {
  if (!code || !secret || code.length !== 6 || !/^\d{6}$/.test(code)) return false;
  const key = decodeBase32(secret);
  const T = BigInt(Math.floor(now / 1000 / 30));

  // Check T-1, T, T+1 for clock skew tolerance
  for (const delta of [-1n, 0n, 1n]) {
    const candidate = hotpCode(key, T + delta);
    if (crypto.timingSafeEqual(Buffer.from(candidate, 'utf8'), Buffer.from(code, 'utf8'))) {
      return true;
    }
  }
  return false;
}

// ── TOTP secret generation ─────────────────────────────────────────────────────

export function generateTotpSecret(): string {
  const bytes = crypto.randomBytes(20);
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let result = '', bits = 0, value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      result += alpha[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) result += alpha[(value << (5 - bits)) & 31];
  return result;
}

// ── Client address resolution ─────────────────────────────────────────────────
// The GUI is commonly exposed directly (no reverse proxy), which makes the
// x-forwarded-for header client-controlled: an attacker can rotate it to
// bypass per-IP lockout. Trust it only behind an explicitly configured proxy.

/**
 * Resolve the client IP for rate limiting.
 * Prefers the socket peer address (Astro.clientAddress); x-forwarded-for is
 * honored only when TRUST_PROXY=true is set in the environment.
 */
export function getClientAddress(request: Request, socketAddress?: string): string {
  if (process.env.TRUST_PROXY === 'true') {
    const xff = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
  }
  return socketAddress ?? 'unknown';
}

// ── Rate limiting ─────────────────────────────────────────────────────────────
// Per-IP maps are pruned on every check (mirrors createChallenge in passkey.ts)
// so failed-attempt and RPC entries cannot grow without bound.

const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

interface RateEntry {
  count: number;
  resetAt: number;
}

const loginAttempts = new Map<string, RateEntry>();
const verifying = new Map<string, number>();
let inFlight = 0;

/** Reserve before reading the form; always release in a finally block. */
export function reserveLogin(ip: string): (() => void) | null {
  const count = verifying.get(ip) ?? 0;
  if (inFlight >= 8 || count >= 2 || !checkLoginRateLimit(ip)) return null;
  verifying.set(ip, count + 1);
  inFlight++;
  return () => {
    const remaining = (verifying.get(ip) ?? 1) - 1;
    if (remaining) verifying.set(ip, remaining);
    else verifying.delete(ip);
    inFlight--;
  };
}

function pruneExpired(map: Map<string, RateEntry>, now: number): void {
  for (const [key, entry] of map) {
    if (now >= entry.resetAt) map.delete(key);
  }
}

export function checkLoginRateLimit(ip: string): boolean {
  const now = Date.now();
  pruneExpired(loginAttempts, now);
  const entry = loginAttempts.get(ip);
  if (!entry || now >= entry.resetAt) return true;
  return entry.count < LOGIN_MAX_ATTEMPTS;
}

export function recordLoginFailure(ip: string): void {
  const now = Date.now();
  pruneExpired(loginAttempts, now);
  const entry = loginAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

/** Clear all in-memory login rate-limit lockouts (e.g. after an operator resets credentials in prefs). */
export function clearLoginRateLimits(): void {
  loginAttempts.clear();
  bootstrapAttempts.clear();
}

// ── Bootstrap KDF throttling ─────────────────────────────────────────────────
// The pre-bootstrap endpoints (login step 1 and first-time /setup) run
// expensive key derivation for unauthenticated visitors, and step 1 never
// produces a password *failure* by design (any ≥8-char password is accepted),
// so the login limiter above cannot see it. A plain per-IP fixed-window
// counter keeps a fresh install from being turned into a free KDF farm while
// the owner has not yet completed setup.

const BOOTSTRAP_MAX_ATTEMPTS = 10;
const BOOTSTRAP_WINDOW_MS = 10 * 60 * 1000;

const bootstrapAttempts = new Map<string, RateEntry>();

export function checkBootstrapRateLimit(ip: string): boolean {
  const now = Date.now();
  pruneExpired(bootstrapAttempts, now);
  const entry = bootstrapAttempts.get(ip);
  if (!entry || now >= entry.resetAt) return true;
  return entry.count < BOOTSTRAP_MAX_ATTEMPTS;
}

export function recordBootstrapAttempt(ip: string): void {
  const now = Date.now();
  pruneExpired(bootstrapAttempts, now);
  const entry = bootstrapAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    bootstrapAttempts.set(ip, { count: 1, resetAt: now + BOOTSTRAP_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

// ── RPC rate limiting ──────────────────────────────────────────────────────────
// Max 500 requests per 60 seconds per IP.

const RPC_MAX_REQUESTS = 500;
const RPC_WINDOW_MS = 60 * 1000;

const rpcAttempts = new Map<string, RateEntry>();

export function checkRpcRateLimit(ip: string): boolean {
  const now = Date.now();
  pruneExpired(rpcAttempts, now);
  const entry = rpcAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    rpcAttempts.set(ip, { count: 1, resetAt: now + RPC_WINDOW_MS });
    return true;
  }
  entry.count += 1;
  return entry.count <= RPC_MAX_REQUESTS;
}
