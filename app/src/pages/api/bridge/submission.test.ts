import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './submission';
import { deletePref, setPref } from '@/lib/prefs-db';
import { requireStepUp } from '@/lib/step-up';

vi.hoisted(() => { process.env.PREFS_DB_PATH = ':memory:'; });
vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));
const attempt = { action: 'reserve', direction: 'm2e', receiver: 'fixture', amount: '2', asset: 'TEST' };
const post = (body: object) => POST({ request: new Request('http://localhost/api/bridge/submission', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}) } as Parameters<typeof POST>[0]);
const read = async () => (await GET({} as Parameters<typeof GET>[0])).json();
beforeEach(() => { deletePref('bridge.pending'); vi.resetAllMocks(); });

it('reserves one deposit across clients and does not store raw payloads', async () => {
  const replies = await Promise.all([post({ ...attempt, raw_transaction: 'private' }), post(attempt)]);
  expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
  const { pending } = await read();
  expect(pending).toMatchObject({ receiver: 'fixture', amount: '2' });
  expect(pending).not.toHaveProperty('raw_transaction');
  expect((await post({ action: 'ack', id: 'old', uuid: crypto.randomUUID() })).status).toBe(409);
  expect((await post({ action: 'ack', id: pending.id, uuid: '' })).status).toBe(400);
  expect((await post(attempt)).status).toBe(409);
  expect((await post({ action: 'ack', id: pending.id, uuid: crypto.randomUUID() })).status).toBe(200);
  expect((await read()).pending).toBeNull();
});

it('retains the ETH hash and requires explicit verification to resolve a lost acknowledgement', async () => {
  await post({ ...attempt, direction: 'e2m' });
  const { pending } = await read();
  const hash = `0x${'a'.repeat(64)}`;
  await post({ action: 'hash', id: pending.id, hash });
  const { pending: saved } = await read();
  expect(saved.hash).toBe(hash);
  const resolve = { action: 'resolve', id: saved.id, verified: true, totp_code: '123456' };
  expect((await post(resolve)).status).toBe(409);
  setPref('bridge.pending', { ...saved, startedAt: Date.now() - 600_000 });
  vi.mocked(requireStepUp).mockReturnValueOnce({ ok: false, error: 'Invalid code', status: 401 });
  expect((await post(resolve)).status).toBe(401);
  expect((await post(attempt)).status).toBe(409);
  vi.mocked(requireStepUp).mockReturnValueOnce({ ok: true });
  expect((await post(resolve)).status).toBe(200);
  expect((await read()).pending).toBeNull();
});
