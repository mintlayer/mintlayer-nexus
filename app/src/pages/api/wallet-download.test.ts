import type { APIContext } from 'astro';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { requireStepUp } from '@/lib/step-up';
import { POST } from './wallet-download';

const selection = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prefs-db', () => ({ getPref: (key: string) => key === 'wallet.selection' ? selection() : null }));
vi.mock('@/lib/wallet-rpc', () => ({ walletInfo: async () => ({ wallet_id: 'active' }) }));
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));
vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));

function request(code: string, wallet_id = 'active'): APIContext {
  return {
    request: new Request('http://localhost/api/wallet-download', {
      method: 'POST', body: new URLSearchParams({ totp_code: code, wallet_id }),
    }),
    clientAddress: '127.0.0.1',
  } as APIContext;
}

describe('wallet backup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    selection.mockReturnValue({ file: 'mintlayer.wallet', id: 'active' });
  });

  it('refuses to back up the default file after an external client opens another wallet', async () => {
    selection.mockReturnValue({ file: 'mintlayer.wallet', id: 'other' });
    expect((await POST(request('123456'))).status).toBe(409);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('does not export an unverified default even when the daemon agrees with the displayed wallet', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(readFile).mockResolvedValue(Buffer.from('original'));
    selection.mockReturnValue(null);
    expect((await POST(request('123456'))).status).toBe(409);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('rejects an export requested by a previous wallet tab before consuming its code', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(readFile).mockResolvedValue(Buffer.from('current wallet'));
    expect((await POST(request('123456', 'previous'))).status).toBe(409);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('does not read the backup when confirmation fails', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: false, status: 401, error: 'Invalid code' });
    const res = await POST(request(''));
    expect(res.status).toBe(401);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses to export the wrong wallet and reads the selected upload only on a match', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    const file = 'upload-11111111-2222-3333-4444-555555555555.wallet';
    selection.mockReturnValueOnce({ file, id: 'other' }).mockReturnValueOnce({ file, id: 'active' });
    expect((await POST(request('123456'))).status).toBe(409);
    expect(readFile).not.toHaveBeenCalled();
    vi.mocked(readFile).mockResolvedValue(Buffer.from('selected'));
    expect(await (await POST(request('123456'))).text()).toBe('selected');
    expect(readFile).toHaveBeenCalledWith(expect.stringContaining(file));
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
