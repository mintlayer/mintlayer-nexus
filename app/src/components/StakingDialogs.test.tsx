// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DelegationPanel from './DelegationPanel';
import { CreatePoolModal, DecommissionButton } from './PoolActions';
import { stakeTrade } from '@/lib/stake-trade-client';
import { rpc } from '@/lib/client-rpc';

vi.mock('@/lib/stake-trade-client', () => ({ stakeTrade: vi.fn() }));
vi.mock('@/lib/client-rpc', () => ({ rpc: vi.fn() }));
vi.mock('@/lib/txWatcher', () => ({ watchTx: vi.fn() }));
vi.mock('@/lib/toastStore', () => ({ submitWithToast: (fn: () => Promise<string>) => fn() }));
const delegation = { delegation_id: 'delegation-A', pool_id: 'pool-A', balance: { atoms: '1000000000000', decimal: '10' } };
const account = { index: 2, name: 'Ops' };
const context = { walletId: 'test', network: 'regtest', scope: 2, accounts: [{ index: 0, name: null }, { index: 1, name: null }, account] };
function overview() {
  render(<>
    <CreatePoolModal context={context} />
    <DecommissionButton account={account} poolId="pool-A" />
    <DelegationPanel context={context} poolId="pool-B" initialDelegations={[{ account, delegation }]} />
  </>);
}
function open(name: string) {
  const trigger = screen.getByRole('button', { name });
  trigger.focus();
  fireEvent.click(trigger);
  return within(screen.getByRole('dialog', { name }));
}
function fillCode() {
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } });
}
const success = { ok: true as const, results: [{ tx_id: 'tx' }] };
beforeEach(() => {
  vi.mocked(stakeTrade).mockResolvedValue(success);
  vi.mocked(rpc).mockImplementation(async method => {
    if (method === 'address_show') return [{ purpose: 'Receive', used: false, address: 'receive' }];
    throw new Error('List refresh failed');
  });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('previews only the selected account’s first unused receive address and clears approval', async () => {
  render(<CreatePoolModal context={{ ...context, scope: 'all' }} />);
  const dialog = open('Create Pool');
  const pick = dialog.getByRole('button', { name: 'Use first unused address' });
  expect(pick).toBeDisabled();
  const source = dialog.getByRole('combobox');
  fireEvent.change(source, { target: { value: '2' } });
  vi.mocked(rpc).mockResolvedValueOnce([
    { purpose: 'Receive', used: true, address: 'old' }, { purpose: 'Change', used: false, address: 'change' },
    { purpose: 'Receive', address: 'unknown' }, { purpose: 'Receive', used: false, address: 'first' },
    { purpose: 'Receive', used: false, address: 'next' },
  ]);
  fillCode();
  fireEvent.click(pick);
  expect(await dialog.findByDisplayValue('first')).toBeTruthy();
  expect(rpc).toHaveBeenCalledExactlyOnceWith('address_show', { account: 2, include_change_addresses: false });
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  fireEvent.change(source, { target: { value: '1' } });
  expect(dialog.getByLabelText('Decommission address')).toHaveValue('');
  expect(stakeTrade).not.toHaveBeenCalled();
});

it('does not overwrite a manual address with a late lookup', async () => {
  overview();
  const dialog = open('Create Pool');
  fireEvent.click(dialog.getByRole('button', { name: 'Use first unused address' }));
  const input = dialog.getByLabelText('Decommission address');
  fireEvent.change(input, { target: { value: 'manual' } });
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Use first unused address' })).toBeEnabled());
  expect(input).toHaveValue('manual');
});

it('keeps fields out of the overview and discards drafts on cancel or Escape', () => {
  overview();
  expect(document.querySelector('input')).toBeNull();
  const add = open('Add funds');
  fireEvent.change(add.getByLabelText('Amount (ML)'), { target: { value: '2' } });
  fillCode();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByRole('button', { name: 'Add funds' })).toHaveFocus();
  const withdraw = open('Withdraw');
  expect(withdraw.getByLabelText('Amount (ML)')).toHaveDisplayValue('');
  expect(withdraw.getByLabelText('Authenticator code')).toHaveValue('');
  fireEvent.click(withdraw.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(rpc).not.toHaveBeenCalled();
  expect(stakeTrade).not.toHaveBeenCalled();
});

it.each([
  ['Dismiss Pool', 'staking_decommission_pool', { pool_id: 'pool-A', output_address: null }],
  ['Create Delegation', 'delegation_create', { pool_id: 'pool-B', address: 'receive', options: {} }],
  ['Add funds', 'delegation_stake', { delegation_id: 'delegation-A', amount: { decimal: '1.25' }, options: {} }],
  ['Withdraw', 'delegation_withdraw', { delegation_id: 'delegation-A', address: 'receive', amount: { decimal: '1.25' }, options: {} }],
  ['Sweep All', 'staking_sweep_delegation', { delegation_id: 'delegation-A', destination_address: 'receive', options: {} }],
] as const)('confirms only the selected %s operation with a fresh code', async (name, action, params) => {
  overview();
  const dialog = open(name);
  expect(dialog.getByText('pool_id' in params ? params.pool_id : params.delegation_id)).toBeInTheDocument();
  const submit = dialog.getByRole('button', { name });
  expect(submit).toBeDisabled();
  if ('amount' in params) fireEvent.change(dialog.getByLabelText('Amount (ML)'), { target: { value: '1.25' } });
  expect(rpc).not.toHaveBeenCalled();
  fillCode();
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(stakeTrade).toHaveBeenCalledExactlyOnceWith({ action, params: { account: 2, ...params } }, '123456');
  for (const [, args] of vi.mocked(rpc).mock.calls) expect(args).toMatchObject({ account: 2 });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('requires a source before deriving a delegation address in all accounts mode', async () => {
  render(<DelegationPanel context={{ ...context, scope: 'all' }} poolId="pool-B" initialDelegations={[]} />);
  const dialog = open('Create Delegation');
  fillCode();
  const code = dialog.getByLabelText('Authenticator code');
  fireEvent.submit(code.closest('form')!);
  expect(await dialog.findByRole('alert')).toHaveTextContent('account');
  expect(rpc).not.toHaveBeenCalled();
  fireEvent.change(dialog.getByRole('combobox'), { target: { value: '1' } });
  expect(code).toHaveValue('');
});

it('does not request a wallet address for an invalid withdrawal', async () => {
  overview();
  const dialog = open('Withdraw');
  fireEvent.change(dialog.getByLabelText('Amount (ML)'), { target: { value: '-1' } });
  fillCode();
  fireEvent.click(dialog.getByRole('button', { name: 'Withdraw' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('positive ML amount');
  expect(rpc).not.toHaveBeenCalled();
  expect(stakeTrade).not.toHaveBeenCalled();
});

it('shows an uncertain submission without offering a second submit', async () => {
  vi.mocked(stakeTrade).mockResolvedValueOnce({ ok: false, error: 'Check history', outcome_unknown: true, status: 0 });
  overview();
  const dialog = open('Sweep All');
  fillCode();
  fireEvent.click(dialog.getByRole('button', { name: 'Sweep All' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check history');
  expect(dialog.queryByRole('button', { name: 'Sweep All' })).toBeNull();
  expect(dialog.getByRole('button', { name: 'Close' })).toBeEnabled();
});

it('blocks dismissal and duplicate submits while pending, then clears a consumed code', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof stakeTrade>>) => void;
  vi.mocked(stakeTrade).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  overview();
  const dialog = open('Dismiss Pool');
  fillCode();
  const form = dialog.getByLabelText('Authenticator code').closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  resolve({ ok: false, error: 'Rejected', code_consumed: true, status: 400 });
  expect(await screen.findByRole('alert')).toHaveTextContent('Rejected');
  expect(stakeTrade).toHaveBeenCalledTimes(1);
  expect(dialog.getByLabelText('Authenticator code')).toHaveValue('');
});
