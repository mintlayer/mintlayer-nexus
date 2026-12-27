// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import NFTMarketplace from './NFTMarketplace';
import { stakeTrade } from '@/lib/stake-trade-client';

import { rpc } from '@/lib/client-rpc';

const context = {
  walletId: 'wallet', network: 'testnet', scope: 1,
  accounts: [{ index: 0, name: null }, { index: 1, name: 'Trading' }],
};
const item = { name: 'Example', ticker: 'EX', tokenId: 'nft-A', iconUri: null };
const orders = ['A', 'B'].map((id, index) => ({
  order_id: `order-${id}`,
  initially_given: { type: 'Token', content: { id: `nft-${id}`, amount: { atoms: '1' } } },
  give_balance: { atoms: '1' }, ask_balance: { decimal: String(index + 1) },
  existing_order_data: { ask_balance: { decimal: String(index + 1) } },
}));
vi.mock('@/lib/client-rpc', () => ({ rpc: vi.fn(async (method: string, params: { account: number }) => {
  if (method === 'address_new') return { address: 'receive' };
  if (method === 'order_list_all_active') return orders;
  if (method === 'order_list_own') return [orders[1 - params.account]];
  return [];
}) }));
vi.mock('@/lib/stake-trade-client', () => ({ stakeTrade: vi.fn(async () => ({ ok: true, results: [] })) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function submit(title: string) {
  const dialog = within(await screen.findByRole('dialog', { name: title }));
  expect(dialog.getByText('Trading (#1)')).toBeInTheDocument();
  const code = dialog.getByLabelText('Authenticator code');
  expect(code).toHaveValue('');
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.click(dialog.getByRole('button', { name: title }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

it('keeps a cancelled code out of a different NFT purchase and binds the price to its order', async () => {
  render(<NFTMarketplace context={context} ownedNFTs={[]} />);
  fireEvent.click(await screen.findByText('Buy for 1 ML'));
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '987654' } });
  fireEvent.click(screen.getByText('Cancel'));
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(screen.getByText('Buy for 2 ML'));
  expect(screen.getByText('NFT ID: nft-B')).toBeInTheDocument();
  await submit('Buy for 2 ML');
  expect(rpc).toHaveBeenCalledWith('order_list_all_active', expect.objectContaining({ account: 1 }));
  expect(stakeTrade).toHaveBeenCalledExactlyOnceWith({ action: 'order_fill', params: {
    account: 1, order_id: 'order-B', fill_amount_in_ask_currency: { decimal: '2' }, output_address: null, options: {},
  } }, '123456');
});

it('lists one NFT at the chosen price, then uses a separate code field to cancel', async () => {
  render(<NFTMarketplace context={context} ownedNFTs={[item]} initialNFTId={item.tokenId} />);
  fireEvent.change(await screen.findByLabelText('Price (ML)'), { target: { value: '1.25' } });
  await submit('List NFT for Sale');
  expect(rpc).toHaveBeenCalledWith('address_new', { account: 1 });
  expect(rpc).toHaveBeenCalledWith('order_list_own', { account: 1 });
  expect(stakeTrade).toHaveBeenCalledWith({ action: 'order_create', params: {
    account: 1, give: { type: 'Token', content: { id: item.tokenId, amount: { atoms: '1' } } },
    ask: { type: 'Coin', content: { amount: { decimal: '1.25' } } }, conclude_address: 'receive', options: {},
  } }, '123456');
  fireEvent.click(await screen.findByText('Cancel listing'));
  await submit('Cancel listing');
  expect(stakeTrade).toHaveBeenLastCalledWith({ action: 'order_conclude', params: { account: 1, order_id: 'order-A' } }, '123456');
});

it('consolidates active listings without implicitly browsing or opening a sale in all accounts', async () => {
  render(<NFTMarketplace context={{ ...context, scope: 'all' }} ownedNFTs={[item]} initialNFTId={item.tokenId} />);
  const cancel = await screen.findAllByText('Cancel listing');
  expect(cancel).toHaveLength(2);
  expect(screen.getByText('Account 0')).toBeInTheDocument();
  expect(screen.getByText('Trading (#1)')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(rpc).not.toHaveBeenCalledWith('order_list_all_active', expect.anything());
  fireEvent.click(cancel[1]);
  await submit('Cancel listing');
  expect(stakeTrade).toHaveBeenCalledExactlyOnceWith({ action: 'order_conclude', params: { account: 1, order_id: 'order-A' } }, '123456');
});
