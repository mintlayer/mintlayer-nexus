// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import OrderBook from './OrderBook';

const asks = vi.hoisted(() => vi.fn());
vi.mock('@/lib/client-rpc', () => ({
  rpc: async (method: string, params: { give_currency?: { type: string } }) => {
    if (method === 'account_balance') return { coins: { decimal: '10' }, tokens: {} };
    return params.give_currency?.type === 'Token' ? asks() : [];
  },
}));
vi.mock('@/lib/token-info-client', () => ({ getTokensInfoByIds: async () => new Map() }));

const book = [{ order_id: 'first', ask_balance: { decimal: '6', atoms: '6' }, give_balance: { decimal: '2', atoms: '2' } }];
beforeEach(() => {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, value: [
    { tokenId: 'one', ticker: 'ONE' }, { tokenId: 'two', ticker: 'TWO' },
  ] }));
  asks.mockResolvedValue(book);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([['Freeze', 'order_freeze'], ['Conclude', 'order_conclude']])('binds %s to the selected order only', async (label, action) => {
  const amount = { decimal: '2', atoms: '2' };
  const orders = ['first', 'second'].map(order_id => ({
    order_id, initially_given: { type: 'Coin' as const, content: { amount } },
    initially_asked: { type: 'Token' as const, content: { amount, id: 'one' } },
    existing_order_data: { ask_balance: amount, give_balance: amount, creation_timestamp: { timestamp: 1 }, is_frozen: false },
    is_marked_as_frozen_in_wallet: false, is_marked_as_concluded_in_wallet: false,
  }));
  render(<OrderBook initialOwnOrders={orders} />);
  await screen.findByText('Fill form');
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: label })[1]);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText('Order ID: second')).toBeInTheDocument();
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: false, error: 'Rejected', code_consumed: true }, { status: 400 }));
  vi.stubGlobal('fetch', send);
  fireEvent.change(dialog.getByLabelText('Authenticator code'), { target: { value: '123456' } });
  fireEvent.click(dialog.getByRole('button', { name: `${label} order` }));
  await dialog.findByRole('alert');
  expect(JSON.parse(String(send.mock.calls[0][1].body))).toEqual({
    actions: [{ action, params: { account: 0, order_id: 'second' } }], totp_code: '123456',
  });
  expect(dialog.getByLabelText('Authenticator code')).toHaveValue('');
});

it('keeps the original pair mounted through a delayed rejection', async () => {
  render(<OrderBook initialOwnOrders={[]} />);
  const fill = await screen.findByText('Fill form');
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(fill);
  expect(screen.getByRole('dialog', { name: 'Place Order' })).toBeInTheDocument();
  const code = screen.getByPlaceholderText('000000');
  fireEvent.change(code, { target: { value: '123456' } });
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal('fetch', () => pending);
  fireEvent.submit(code.closest('form')!);
  const picker = screen.getByRole('combobox');
  expect(picker).toBeDisabled();
  fireEvent.change(picker, { target: { value: 'two' } });
  await act(async () => finish(Response.json({ ok: false, error: 'Wallet changed' }, { status: 409 })));
  expect(await screen.findByText('Wallet changed')).toBeInTheDocument();
  expect(picker).toBeEnabled();
});

it('keeps the uncertainty warning visible when an order loses its response', async () => {
  render(<OrderBook initialOwnOrders={[]} />);
  const fill = await screen.findByText('Fill form');
  fireEvent.click(fill);
  const code = screen.getByPlaceholderText('000000');
  fireEvent.change(code, { target: { value: '123456' } });
  vi.stubGlobal('fetch', async () => { throw new Error('lost response'); });
  fireEvent.submit(code.closest('form')!);
  expect(await screen.findByText(/Submission status unknown/)).toHaveTextContent('Check wallet history');
});

it('discards a trading code when cancelling a copied order', async () => {
  render(<OrderBook initialOwnOrders={[]} />);
  fireEvent.click(await screen.findByText('Fill form'));
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Place Order' }));
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  expect(screen.queryByDisplayValue('2')).toBeNull();
});

it('discards copied limit terms when a different pair is selected', async () => {
  render(<OrderBook initialOwnOrders={[]} />);
  const fill = await screen.findByText('Fill form');
  fireEvent.click(fill);
  expect(screen.getByDisplayValue('2')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'two' } });
  await screen.findByText('Fill form');
  expect(screen.queryByDisplayValue('2')).not.toBeInTheDocument();
  expect(screen.queryByDisplayValue('3')).not.toBeInTheDocument();
});

it('does not repopulate the manual market form from a late book response', async () => {
  let finish!: (orders: typeof book) => void;
  asks.mockReturnValueOnce(new Promise<typeof book>(resolve => { finish = resolve; }));
  render(<OrderBook initialOwnOrders={[]} />);
  const picker = await screen.findByRole('combobox');
  fireEvent.change(picker, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Place Order' }));
  fireEvent.change(screen.getByPlaceholderText('mmltk1…'), { target: { value: 'other' } });
  fireEvent.click(screen.getByRole('button', { name: /^(market)$/i }));
  await act(async () => { finish(book); });
  expect(screen.queryByText(/Best ask/i)).not.toBeInTheDocument();
});
