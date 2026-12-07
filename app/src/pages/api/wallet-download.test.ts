import type { APIContext } from 'astro';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { requireStepUp } from '@/lib/step-up';
import { POST } from './wallet-download';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));
vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));

function request(code: string): APIContext {
  return {
    request: new Request('http://localhost/api/wallet-download', {
      method: 'POST', body: new URLSearchParams({ totp_code: code }),
    }),
    clientAddress: '127.0.0.1',
  } as APIContext;
}

describe('wallet backup', () => {
  beforeEach(() => vi.resetAllMocks());

  it('does not read the backup when confirmation fails', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: false, status: 401, error: 'Invalid code' });
    const res = await POST(request(''));
    expect(res.status).toBe(401);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('sends an attachment without caching after confirmation', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(readFile).mockResolvedValue(Buffer.from('test backup'));
    const res = await POST(request('123456'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Disposition')).toContain('attachment');
    expect(await res.text()).toBe('test backup');
  });
});
