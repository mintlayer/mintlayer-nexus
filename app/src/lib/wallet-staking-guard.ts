import { mapAccounts } from './account-snapshots';
import { accountContext } from './accounts';
import { getStakingStatus, walletLockPrivateKeys, type StakingStatus, type WalletInfo } from './wallet-rpc';
import { walletNetwork } from './wallet-selection';

export type WalletStaking = StakingStatus | 'Locked' | 'Unknown';

export async function readWalletStaking(info: WalletInfo | null, expectedId: string | undefined): Promise<WalletStaking> {
  if (!info || !expectedId || info.wallet_id !== expectedId) return 'Unknown';
  let context;
  try {
    // Locking affects the entire wallet, irrespective of the page's account filter.
    context = accountContext(info, walletNetwork(), new URLSearchParams());
  } catch {
    return 'Unknown';
  }
  const { results } = await mapAccounts(context, 4, async ({ index }): Promise<WalletStaking> => {
    try {
      const status = await getStakingStatus(index);
      return status === 'Staking' || status === 'NotStaking' ? status : 'Unknown';
    } catch (error) {
      // Preserve the key-state probe without ever fetching seed material.
      return error instanceof Error && /\blocked\b/i.test(error.message) ? 'Locked' : 'Unknown';
    }
  });
  if (results.some(row => 'value' in row && row.value === 'Staking')) return 'Staking';
  if (results.every(row => 'value' in row && row.value === 'Locked')) return 'Locked';
  return results.every(row => 'value' in row && row.value === 'NotStaking') ? 'NotStaking' : 'Unknown';
}

/** Run under the management POST's wallet lease, never using a display snapshot. */
export async function lockIfIdle(info: WalletInfo | null, expectedId: string | undefined): Promise<WalletStaking> {
  const status = await readWalletStaking(info, expectedId);
  if (status === 'NotStaking') await walletLockPrivateKeys();
  return status;
}
