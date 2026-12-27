import type { APIContext } from 'astro';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './transaction-abandon';
import { requireStepUp } from '@/lib/step-up';
import { rpcCall } from '@/lib/wallet-rpc';

vi.mock('@/lib/wallet-rpc', () => ({ rpcCall: vi.fn(), WalletRpcError: class extends Error {} }));
vi.mock('@/lib/step-up', () => ({
  requireStepUp: vi.fn(),
  totpFromBody: (body: Record<string, unknown>) => body.totp_code,
}));

const transaction_id = 'ab'.repeat(32);
function abandon(targetAccount: number | undefined, account: unknown, id = transaction_id) {
  const request = new Request('http://localhost/api/transaction-abandon', {
    method: 'POST', body: JSON.stringify({ account, transaction_id: id, totp_code: '123456' }),
  });
  return POST({ request, locals: { targetAccount }, clientAddress: '127.0.0.1' } as unknown as APIContext);
}

describe('POST /api/transaction-abandon', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
  });

  it.each([0, 2])('abandons only for verified account %i after step-up', async account => {
    const response = await abandon(account, account);
    expect(await response.json()).toEqual({ ok: true });
    expect(requireStepUp).toHaveBeenCalledWith('123456', expect.any(Request), '127.0.0.1');
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith('transaction_abandon', { account, transaction_id });
  });

  it.each([
    [undefined, undefined], [undefined, 0], [1, undefined], [1, 0], [1, '1'], [1, 'all'], [0, null],
    [-1, -1], [1.5, 1.5], [2 ** 31, 2 ** 31],
  ] as const)('rejects target %s and body account %s before step-up', async (target, account) => {
    expect((await abandon(target, account)).status).toBe(409);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('rejects invalid transaction IDs before step-up', async () => {
    expect((await abandon(1, 1, 'invalid')).status).toBe(400);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('requires a fresh code per action and surfaces step-up failures', async () => {
    vi.mocked(requireStepUp).mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: false, status: 403, error: 'Used code' });
    await abandon(1, 1);
    const response = await abandon(1, 1, 'cd'.repeat(32));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: 'Used code' });
    expect(rpcCall).toHaveBeenCalledTimes(1);
  });
});
