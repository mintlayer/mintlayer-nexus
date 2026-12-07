import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requireStepUp } from '@/lib/step-up';
import { newAddress, showAddresses, sweepSpendable, type AddressEntry } from '@/lib/wallet-rpc';
import { consolidateWallet } from './consolidate-wallet';

vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));
vi.mock('@/lib/wallet-rpc', () => ({ newAddress: vi.fn(), showAddresses: vi.fn(), sweepSpendable: vi.fn() }));

const request = new Request('https://localhost/management/addresses', { method: 'POST' });

describe('consolidation', () => {
  beforeEach(() => vi.resetAllMocks());

  it('stops before consulting or changing wallet state without confirmation', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: false, status: 401, error: 'Invalid code' });
    expect(await consolidateWallet('', request)).toMatchObject({ count: 0, error: 'Invalid code' });
    expect(showAddresses).not.toHaveBeenCalled();
    expect(newAddress).not.toHaveBeenCalled();
    expect(sweepSpendable).not.toHaveBeenCalled();
  });

  it('does not allocate a destination when no funded addresses are selected', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(showAddresses).mockResolvedValue([]);
    expect(await consolidateWallet('123456', request)).toMatchObject({ count: 0, destination: null });
    expect(newAddress).not.toHaveBeenCalled();
    expect(sweepSpendable).not.toHaveBeenCalled();
  });

  it('retains the submitted count and last transaction when a later batch fails', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(showAddresses).mockResolvedValue(Array.from({ length: 21 }, (_, i) => ({
      address: `source-${i}`, coins: { decimal: '1' },
    }) as AddressEntry));
    vi.mocked(newAddress).mockResolvedValue({ address: 'new-destination', index: '1' });
    vi.mocked(sweepSpendable).mockResolvedValueOnce({
      tx_id: 'test-tx', broadcasted: true, fees: { coins: { decimal: '0.1' }, tokens: {} },
    }).mockRejectedValueOnce(new Error('Could not submit'));
    const result = await consolidateWallet('123456', request);
    expect(result).toMatchObject({ count: 1, last: { tx_id: 'test-tx' }, error: 'Could not submit' });
    expect(vi.mocked(sweepSpendable).mock.calls.map(([, batch]) => batch.length)).toEqual([20, 1]);
  });
});
