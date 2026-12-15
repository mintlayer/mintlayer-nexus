import { describe, it, expect, vi, afterEach } from 'vitest';

const spawnMock = vi.fn(() => ({
  on: vi.fn(),
  unref: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: (...a: unknown[]) => spawnMock(...(a as [])),
}));

import { POST } from '@/pages/api/desktop/open-browser';

function makeReq(body?: unknown) {
  return {
    request: new Request('http://localhost:14321/api/desktop/open-browser', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : '',
    }),
  } as unknown as Parameters<typeof POST>[0];
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('POST /api/desktop/open-browser', () => {
  it('returns 404 outside Desktop runtime', async () => {
    vi.stubEnv('ML_RUNTIME', '');
    const res = await POST(makeReq({ path: '/bridge' }));
    expect(res.status).toBe(404);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('opens a sanitized loopback path on Desktop and blocks external redirects', async () => {
    vi.stubEnv('ML_RUNTIME', 'desktop');
    vi.stubEnv('PORT', '14321');

    const res1 = await POST(makeReq({ path: '/bridge' }));
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      ok: true,
      url: 'http://localhost:14321/bridge',
    });

    // External URL attempt degrades safely to loopback '/'
    const res2 = await POST(makeReq({ path: 'https://evil.example/phish' }));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({
      ok: true,
      url: 'http://localhost:14321/',
    });
  });
});
