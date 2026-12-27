import { requireStepUp } from '@/lib/step-up';
import { newAddress, showAddresses, sweepSpendable, type SweepResult } from '@/lib/wallet-rpc';

const BATCH_SIZE = 20;

interface ConsolidationResult {
  destination: string | null;
  last: SweepResult | null;
  count: number;
  error: string | null;
}

export async function consolidateWallet(account: number, code: unknown, request: Request, clientAddress?: string): Promise<ConsolidationResult> {
  const result: ConsolidationResult = { destination: null, last: null, count: 0, error: null };
  if (!Number.isSafeInteger(account) || account < 0) return { ...result, error: 'Account unavailable.' };
  const step = requireStepUp(code, request, clientAddress);
  if (!step.ok) return { ...result, error: step.error };

  try {
    const addresses = await showAddresses(account, true);
    const funded = addresses.filter(a => a.coins.decimal !== '0').map(a => a.address);
    if (funded.length === 0) return { ...result, error: 'No funded addresses to consolidate.' };
    result.destination = (await newAddress(account)).address;
    for (let i = 0; i < funded.length; i += BATCH_SIZE) {
      result.last = await sweepSpendable(result.destination, funded.slice(i, i + BATCH_SIZE), account);
      result.count++;
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : 'Could not consolidate addresses.';
  }
  return result;
}
