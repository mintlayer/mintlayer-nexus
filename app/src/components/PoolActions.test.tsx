// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CreatePoolModal } from './PoolActions';
import ToastContainer from './ToastContainer';
import { toastStore } from '@/lib/toastStore';

vi.mock('@/lib/stake-trade-client', () => ({ stakeTrade: async () => ({ ok: true, results: [{ tx_id: 'pool' }] }) }));
vi.mock('@/lib/txWatcher', () => ({ watchTx: () => new Promise(() => {}) }));
vi.mock('@/lib/client-rpc', () => ({ rpc: async () => [] }));
afterEach(() => { cleanup(); toastStore.dismiss('pool'); });

it.each(['confirmed', 'failed', 'untracked'] as const)('still handles %s after the user hides the toast', async status => {
  render(<><CreatePoolModal initialDecommissionAddress="address" /><ToastContainer /><div role="dialog" /></>);
  fireEvent.click(screen.getByText('Create Pool'));
  for (const [placeholder, value] of [['40000', '40000'], ['5', '5'], ['000000', '123456']]) {
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
  }
  fireEvent.submit(screen.getByPlaceholderText('40000').closest('form')!);
  await screen.findByText(/Awaiting confirmation/);
  fireEvent.click(screen.getByLabelText('Dismiss'));
  expect(screen.queryByLabelText('Dismiss')).toBeNull();
  act(() => toastStore.update('pool', { status }));
  expect(screen.queryByText(/Awaiting confirmation/)).toBeNull();
  expect(screen.getByText(status === 'confirmed' ? /Pool confirmed/ : status === 'failed' ? /Pool creation failed/ : /tracking stopped/)).toBeInTheDocument();
});
