// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CreatePoolModal } from './PoolActions';
import ToastContainer from './ToastContainer';
import { toastStore } from '@/lib/toastStore';

const submit = vi.hoisted(() => vi.fn(async () => ({ ok: true, results: [{ tx_id: 'pool' }] })));
vi.mock('@/lib/stake-trade-client', () => ({ stakeTrade: submit }));
vi.mock('@/lib/txWatcher', () => ({ watchTx: () => new Promise(() => {}) }));
vi.mock('@/lib/client-rpc', () => ({ rpc: async () => [] }));
afterEach(() => { cleanup(); toastStore.dismiss('pool'); });

it.each([['confirmed', '05', '5%'], ['failed', '0.1', '0.1%'], ['untracked', '100', '100%']] as const)(
  'sends an explicit percentage and handles %s after the user hides the toast', async (status, margin, expected) => {
  render(<><CreatePoolModal context={{ walletId: 'test', network: 'regtest', scope: 1, accounts: [{ index: 0, name: null }, { index: 1, name: 'Ops' }] }} /><ToastContainer /><div role="dialog" /></>);
  fireEvent.click(screen.getByText('Create Pool'));
  for (const [placeholder, value] of [['40000', '40000'], ['5', margin], ['Use a new wallet address', 'address'], ['000000', '123456']]) {
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
  }
  fireEvent.submit(screen.getByPlaceholderText('40000').closest('form')!);
  await screen.findByText(/Awaiting confirmation/);
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
    params: expect.objectContaining({ account: 1, margin_ratio_per_thousand: expected }),
  }), '123456');
  fireEvent.click(screen.getByLabelText('Dismiss'));
  expect(screen.queryByLabelText('Dismiss')).toBeNull();
  act(() => toastStore.update('pool', { status }));
  expect(screen.queryByText(/Awaiting confirmation/)).toBeNull();
  expect(screen.getByText(status === 'confirmed' ? /Pool confirmed/ : status === 'failed' ? /Pool creation failed/ : /tracking stopped/)).toBeInTheDocument();
});
