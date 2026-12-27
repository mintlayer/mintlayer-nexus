// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { server } from '@/test/msw-handlers';
import type { AccountContext } from '@/lib/accounts';
import type { StakingStatus } from '@/lib/wallet-rpc';
import StakingControl from './StakingControl';

const accounts = ['Blue', 'Green', 'Gold', null].map((name, index) => ({ index, name }));
const context: AccountContext = { walletId: 'wallet', network: 'testnet', accounts, scope: 'all' };
const row = (index: number, status: StakingStatus | null, eligible: boolean | null = true) =>
  ({ account: accounts[index], status, eligible });
const button = (name: string) => screen.getByRole('button', { name });
const ok = (result: unknown) => HttpResponse.json({ ok: true, result });

function deferredStatus() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

function trackCalls(reply: (method: string, account: number) => Response | Promise<Response>) {
  const calls: [string, number][] = [];
  server.use(http.post('/api/rpc', async ({ request }) => {
    const { method, params } = await request.json() as { method: string; params: { account: number } };
    calls.push([method, params.account]);
    return reply(method, params.account);
  }));
  return calls;
}

it('manages independent active accounts, including one without eligible pools, and stops only the confirmed account', async () => {
  let stopped = false;
  const calls = trackCalls((method, index) => {
    if (method === 'staking_stop') stopped = true;
    return ok(index === 0 || (index === 1 && !stopped) ? 'Staking' : 'NotStaking');
  });
  render(<StakingControl context={context} rows={[
    row(0, 'Staking'), row(1, 'Staking', false), row(2, 'NotStaking', false), row(3, 'NotStaking'),
  ]} />);
  expect(screen.getAllByRole('button')).toEqual([button('Manage staking')]);
  await userEvent.click(button('Manage staking'));
  const dialog = screen.getByRole('dialog', { name: 'Manage staking' });
  await waitFor(() => expect(calls).toHaveLength(4));
  expect(within(dialog).queryByText(/Gold/)).toBeNull();
  expect(within(dialog).getByText('Account 3')).toBeVisible();
  expect(within(dialog).getAllByRole('button', { name: 'Stop staking' })).toHaveLength(2);
  const green = within(dialog).getByRole('group', { name: 'Green (Account 1)' });
  await userEvent.click(within(green).getByRole('button', { name: 'Stop staking' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(calls.every(([method]) => method === 'staking_status')).toBe(true);
  calls.length = 0;
  await userEvent.click(button('Confirm stop'));
  await waitFor(() => expect(screen.queryByText(/Green/)).toBeNull());
  expect(button('Stop staking')).toBeEnabled();
  expect(calls).toEqual([['staking_stop', 1], ['staking_status', 1]]);
});

it('refreshes on reopening without repeating a Start or disabling other accounts during the write', async () => {
  const status = deferredStatus();
  let started = false, checked = false;
  const calls = trackCalls((method, account) => {
    if (method === 'staking_start') { started = true; return status.promise; }
    if (started && account === 1) checked = true;
    return ok((account === 1 ? started : !checked) ? 'Staking' : 'NotStaking');
  });
  render(<StakingControl context={context} rows={[row(0, 'Staking'), row(1, 'NotStaking')]} />);
  await userEvent.click(button('Manage staking'));
  await waitFor(() => expect(calls).toHaveLength(2));
  calls.length = 0;
  await userEvent.click(button('Start staking'));
  expect(button('Start staking')).toBeDisabled();
  expect(button('Stop staking')).toBeEnabled();
  expect(button('Cancel')).toBeDisabled();
  status.resolve(ok(null));
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Stop staking' })).toHaveLength(2));
  await userEvent.click(button('Cancel'));
  await userEvent.click(button('Manage staking'));
  expect(await screen.findByRole('button', { name: 'Start staking' })).toBeEnabled();
  expect(calls).toEqual([['staking_start', 1], ['staking_status', 1], ['staking_status', 0], ['staking_status', 1]]);
});

it('discovers staking changes on first open and distinguishes duplicate account names', async () => {
  const same = accounts.map(a => ({ ...a, name: 'Ops' }));
  trackCalls(() => ok('Staking'));
  render(<StakingControl context={{ ...context, accounts: same }} rows={same.slice(0, 2).map(account => ({ account, status: 'NotStaking', eligible: false }))} />);
  await userEvent.click(button('Manage staking'));
  const second = await screen.findByRole('group', { name: 'Ops (Account 1)' });
  await userEvent.click(within(second).getByRole('button', { name: 'Stop staking' }));
  expect(screen.getByText('Stop staking for Ops (Account 1)?')).toBeVisible();
});

it('verifies deferred status before showing an individual action', async () => {
  const status = deferredStatus();
  const calls = trackCalls(() => status.promise);
  render(<StakingControl context={{ ...context, scope: 1 }} rows={[row(1, null)]} />);
  await waitFor(() => expect(calls).toEqual([['staking_status', 1]]));
  expect(screen.queryByRole('button', { name: 'Start staking' })).toBeNull();
  status.resolve(ok('Staking'));
  expect(await screen.findByRole('button', { name: 'Stop staking' })).toBeEnabled();
});

it('cancels a direct Stop in place without making a request', async () => {
  const calls = trackCalls(() => ok(null));
  render(<StakingControl context={{ ...context, scope: 2 }} rows={[row(2, 'Staking')]} />);
  await userEvent.click(button('Stop staking'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(button('Confirm stop')).toBeEnabled();
  await userEvent.click(button('Cancel'));
  expect(button('Stop staking')).toBeEnabled();
  expect(calls).toEqual([]);
});

it('disables the direct action through verification and does not infer success from the write', async () => {
  const status = deferredStatus();
  const calls = trackCalls(method => method === 'staking_status' ? status.promise : ok(null));
  render(<StakingControl context={{ ...context, scope: 2 }} rows={[row(0, 'Staking'), row(2, 'NotStaking')]} />);
  await userEvent.click(button('Start staking'));
  await waitFor(() => expect(calls).toEqual([['staking_start', 2], ['staking_status', 2]]));
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
  status.resolve(ok('NotStaking'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/not confirmed/i);
  expect(button('Start staking')).toBeEnabled();
});

it('does not offer Start for missing or invalid status or unknown eligibility', async () => {
  const calls = trackCalls((_, account) => ok(account === 1 ? 'unexpected' : 'NotStaking'));
  render(<StakingControl context={context} rows={[row(1, null), row(2, 'NotStaking', null)]} />);
  await userEvent.click(button('Manage staking'));
  expect(screen.queryByRole('button', { name: 'Start staking' })).toBeNull();
  await userEvent.click(button('Retry status'));
  await waitFor(() => expect(button('Retry status')).toBeEnabled());
  expect(screen.queryByRole('button', { name: 'Start staking' })).toBeNull();
  expect(calls).toEqual([['staking_status', 1], ['staking_status', 2], ['staking_status', 1]]);
});

it('reports an uncertain outcome and retries only status, never the mutation', async () => {
  let reads = 0;
  const calls = trackCalls(method => method === 'staking_status' && ++reads === 2 ? ok('Staking') : HttpResponse.error());
  render(<StakingControl context={{ ...context, scope: 1 }} rows={[row(1, 'NotStaking')]} />);
  await userEvent.click(button('Start staking'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/outcome unknown/i);
  await userEvent.click(button('Retry status'));
  expect(await screen.findByRole('button', { name: 'Stop staking' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls).toEqual([['staking_start', 1], ['staking_status', 1], ['staking_status', 1]]);
});

it('preserves the wallet error and shows the verified status after a rejection', async () => {
  trackCalls(method => method === 'staking_status' ? ok('NotStaking')
    : HttpResponse.json({ ok: false, error: { message: 'wallet locked' } }, { status: 502 }));
  render(<StakingControl context={{ ...context, scope: 1 }} rows={[row(1, 'NotStaking')]} />);
  await userEvent.click(button('Start staking'));
  expect(await screen.findByRole('alert')).toHaveTextContent('wallet locked');
  expect(button('Start staking')).toBeEnabled();
});

it('coalesces focus and visibility refreshes without sending a mutation', async () => {
  const status = deferredStatus();
  const calls = trackCalls(() => status.promise);
  render(<StakingControl context={{ ...context, scope: 2 }} rows={[row(2, 'NotStaking')]} />);
  fireEvent(window, new Event('focus'));
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(calls).toEqual([['staking_status', 2]]));
  status.resolve(ok('Staking'));
  expect(await screen.findByRole('button', { name: 'Stop staking' })).toBeEnabled();
  expect(calls).toHaveLength(1);
});
