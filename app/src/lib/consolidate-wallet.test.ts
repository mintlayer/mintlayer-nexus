import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requireStepUp } from '@/lib/step-up';
import { newAddress, showAddresses, sweepSpendable, type AddressEntry } from '@/lib/wallet-rpc';
import { consolidateWallet } from './consolidate-wallet';

vi.mock('@/lib/step-up', () => ({ requireStepUp: vi.fn() }));
vi.mock('@/lib/wallet-rpc', () => ({ newAddress: vi.fn(), showAddresses: vi.fn(), sweepSpendable: vi.fn() }));

const request = new Request('https://localhost/management/addresses', { method: 'POST' });

describe('consolidation', () => {
  beforeEach(() => vi.resetAllMocks());

  it('rejects a missing source before authorization or RPC defaults can select account zero', async () => {
    // @ts-expect-error A missing account must also fail closed at runtime.
    const result = await consolidateWallet(undefined, '123456', request);
    expect(result).toMatchObject({ count: 0, error: 'Account unavailable.' });
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(showAddresses).not.toHaveBeenCalled();
    expect(newAddress).not.toHaveBeenCalled();
    expect(sweepSpendable).not.toHaveBeenCalled();
  });

  it('stops before consulting or changing wallet state without confirmation', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: false, status: 401, error: 'Invalid code' });
    expect(await consolidateWallet(1, '', request)).toMatchObject({ count: 0, error: 'Invalid code' });
    expect(showAddresses).not.toHaveBeenCalled();
    expect(newAddress).not.toHaveBeenCalled();
    expect(sweepSpendable).not.toHaveBeenCalled();
  });

  it('does not allocate a destination when no funded addresses are selected', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(showAddresses).mockResolvedValue([]);
    expect(await consolidateWallet(0, '123456', request)).toMatchObject({ count: 0, destination: null });
    expect(showAddresses).toHaveBeenCalledWith(0, true);
    expect(newAddress).not.toHaveBeenCalled();
    expect(sweepSpendable).not.toHaveBeenCalled();
  });

  it('uses the same nonzero source throughout and retains submitted transactions on partial failure', async () => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: true });
    vi.mocked(showAddresses).mockResolvedValue(Array.from({ length: 21 }, (_, i) => ({
      address: `source-${i}`, coins: { decimal: '1' },
    }) as AddressEntry));
    vi.mocked(newAddress).mockResolvedValue({ address: 'new-destination', index: '1' });
    vi.mocked(sweepSpendable).mockResolvedValueOnce({
      tx_id: 'test-tx', broadcasted: true, fees: { coins: { decimal: '0.1' }, tokens: {} },
    }).mockRejectedValueOnce(new Error('Could not submit'));
    const result = await consolidateWallet(2, '123456', request, '127.0.0.1');
    expect(requireStepUp).toHaveBeenCalledExactlyOnceWith('123456', request, '127.0.0.1');
    expect(showAddresses).toHaveBeenCalledExactlyOnceWith(2, true);
    expect(newAddress).toHaveBeenCalledExactlyOnceWith(2);
    expect(vi.mocked(sweepSpendable).mock.calls).toEqual([
      ['new-destination', Array.from({ length: 20 }, (_, i) => `source-${i}`), 2],
      ['new-destination', ['source-20'], 2],
    ]);
    expect(result).toMatchObject({ count: 1, last: { tx_id: 'test-tx' }, error: 'Could not submit' });
  });
});
