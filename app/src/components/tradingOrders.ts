import { accountLabel, selectedAccounts, type AccountContext, type WalletAccount } from '@/lib/accounts';
import type { OrderInfo } from '@/lib/wallet-rpc';

export type OwnedOrder = OrderInfo & { owner: WalletAccount };

export function tradingAccountLabel(account: WalletAccount): string {
  return account.name?.trim() ? `${accountLabel(account)} (#${account.index})` : accountLabel(account);
}

export async function loadOwnOrders(context: AccountContext, list: (account: number) => Promise<OrderInfo[]>): Promise<OwnedOrder[]> {
  const groups = await Promise.all(selectedAccounts(context).map(async owner => {
    const orders = await list(owner.index);
    return orders.map(order => ({ ...order, owner }));
  }));
  return groups.flat();
}
