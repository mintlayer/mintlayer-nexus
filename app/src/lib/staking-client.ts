import { rpc } from './client-rpc';
import { stakeTrade, type StakeAction } from './stake-trade-client';
import { submitWithToast } from './toastStore';
import { watchTx } from './txWatcher';

export async function freshAddress(account: number): Promise<string> {
  const addresses = await rpc<Array<{ address: string; used: boolean; purpose: string }>>(
    'address_show', { account, include_change_addresses: false },
  );
  const unused = addresses.find(a => a.purpose === 'Receive' && a.used === false && a.address?.trim());
  if (unused) return unused.address;
  const result = await rpc<{ address: string }>('address_new', { account });
  return result.address;
}

export async function submitStakeTrade(action: StakeAction, code: string) {
  const result = await stakeTrade(action, code);
  if (!result.ok) return result;
  const txId = result.results[0]?.tx_id;
  if (typeof txId === 'string' && txId) {
    // Tracking is best-effort: a submitted transaction must never invite a retry.
    await submitWithToast(async () => txId, watchTx).catch(() => {});
  }
  return result;
}
