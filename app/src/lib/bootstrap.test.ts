import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finishBootstrap, pendingBootstrap, restartBootstrap, stageBootstrap } from './bootstrap';
import { deletePref, getPref, setPref, withPrefsTransaction } from './prefs-db';

vi.hoisted(() => { process.env.PREFS_DB_PATH = ':memory:'; });
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('./auth')>(),
  hashPassword: vi.fn().mockResolvedValue('fixture-hash'),
  generateTotpSecret: vi.fn().mockReturnValue('fixture-secret'),
  verifyTOTP: vi.fn((code: string) => code === '123456'),
}));

const signingKey = 'test-only session key for enrollment';
const setupCode = createHmac('sha256', signingKey).update('mintlayer-nexus:setup:v1').digest('hex');

beforeEach(() => {
  vi.stubEnv('SESSION_SECRET', signingKey);
  for (const key of ['password_hash', 'totp_secret', 'session_version', 'password_pending', 'totp_secret_pending', 'bootstrap_token', 'bootstrap_staged_at']) {
    deletePref(`auth.${key}`);
  }
});
afterEach(() => vi.unstubAllEnvs());

describe('first-time authentication', () => {
  it('requires a desktop launch grant and original enrollment cookie', async () => {
    vi.stubEnv('ML_RUNTIME', 'desktop');
    vi.stubEnv('ML_ENROLLMENT_GRANT', 'a'.repeat(64));
    expect((await stageBootstrap('fixture-password', null)).ok).toBe(false);
    const staged = await stageBootstrap('fixture-password', 'a'.repeat(64));
    expect(staged.ok).toBe(true);
    expect(restartBootstrap('other-cookie')).toBe(false);
    if (staged.ok) expect(finishBootstrap(staged.token, '123456')).toBe(1);
    expect(process.env.ML_ENROLLMENT_GRANT).toBeUndefined();
  });

  it('requires proof from the server operator before reserving enrollment', async () => {
    expect(await stageBootstrap('fixture-password', '00'.repeat(32))).toMatchObject({ ok: false });
    expect(pendingBootstrap()).toBeNull();
  });

  it('grants enrollment to one browser and commits credentials and revocation together', async () => {
    setPref('auth.session_version', 3);
    const results = await Promise.all([
      stageBootstrap('fixture-password', setupCode),
      stageBootstrap('fixture-password', setupCode),
    ]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    const pending = pendingBootstrap()!;
    expect(restartBootstrap('other-cookie')).toBe(false);
    expect(finishBootstrap('other-cookie', '123456')).toBeNull();
    expect(finishBootstrap(pending.token, '111111')).toBeNull();
    expect(getPref('auth.password_hash')).toBeNull();
    expect(finishBootstrap(pending.token, '123456')).toBe(4);
    expect(getPref('auth.password_hash')).toBe('fixture-hash');
    expect(getPref('auth.totp_secret')).toBe('fixture-secret');
    expect(getPref('auth.session_version')).toBe(4);
    expect(pendingBootstrap()).toBeNull();
    expect(finishBootstrap(pending.token, '123456')).toBeNull();
    expect(await stageBootstrap('fixture-password', setupCode)).toMatchObject({ ok: false });
  });

  it('rolls back preference updates when a later write fails', () => {
    setPref('auth.session_version', 5);
    expect(() => withPrefsTransaction(() => {
      setPref('auth.password_hash', 'new-fixture-hash');
      setPref('auth.session_version', 6);
      throw new Error('fixture failure');
    })).toThrow('fixture failure');
    expect(getPref('auth.password_hash')).toBeNull();
    expect(getPref('auth.session_version')).toBe(5);
  });
});
