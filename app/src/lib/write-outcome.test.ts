import { afterEach, expect, it, vi } from 'vitest';
import { stakeTrade } from './stake-trade-client';
import { tokenManage } from './token-manage-client';

const submit = [
  () => stakeTrade({ action: 'order_create', params: {} }, '123456'),
  () => tokenManage('token_mint', {}, '123456'),
];
afterEach(() => vi.unstubAllGlobals());

it.each(submit)('recognizes middleware session expiry before submission', async write => {
  vi.stubGlobal('window', { setTimeout: vi.fn() });
  vi.stubGlobal('fetch', async () => Response.json({ error: 'session_expired' }, { status: 401 }));
  const result = await write();
  expect(result).toMatchObject({ ok: false, sessionExpired: true });
  expect(result).not.toHaveProperty('outcome_unknown');
  expect(result).not.toHaveProperty('code_consumed');
});

it.each(submit)('distinguishes lost acknowledgments from explicit rejections', async write => {
  const send = vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('gateway unavailable', { status: 502 }))
    .mockResolvedValueOnce(Response.json({ ok: false, outcome_unknown: true, code_consumed: true }, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'Rejected', code_consumed: true }, { status: 502 }));
  vi.stubGlobal('fetch', send);
  for (let i = 0; i < 3; i++) {
    expect(await write()).toMatchObject({ ok: false, outcome_unknown: true, error: expect.stringContaining('Check wallet history') });
  }
  expect(await write()).toMatchObject({ ok: false, error: 'Rejected' });
  expect(send).toHaveBeenCalledTimes(4);
});
