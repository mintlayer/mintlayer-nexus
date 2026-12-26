// @vitest-environment jsdom
import { it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { server } from '@/test/msw-handlers';
import StakingControl from './StakingControl';

const flows = [
  ['NotStaking', 'Not staking', 'Start staking', 'staking_start', 'Staking', 'Stop staking'],
  ['Staking', 'Staking', 'Stop staking', 'staking_stop', 'Not staking', 'Start staking'],
] as const;

it.each(flows)('shows the current %s status and names the available action', (initialStatus, status, label) => {
  render(<StakingControl initialStatus={initialStatus} />);
  expect(screen.getByRole('status')).toHaveTextContent(status);
  expect(screen.getByRole('button', { name: label })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(flows)('changes %s only when the expected RPC succeeds', async (initialStatus, _, label, method, next, nextLabel) => {
  server.use(http.post('/api/rpc', async ({ request }) => {
    const body = await request.json() as { method: string };
    return body.method === method ? HttpResponse.json({ ok: true, result: null }) : HttpResponse.error();
  }));
  render(<StakingControl initialStatus={initialStatus} />);
  await userEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('button', { name: nextLabel })).toBeEnabled();
  expect(screen.getByRole('status')).toHaveTextContent(next);
});

it.each(flows)('disables the %s action while awaiting a response', async (initialStatus, _, label) => {
  server.use(http.post('/api/rpc', () => new Promise(() => {})));
  render(<StakingControl initialStatus={initialStatus} />);
  await userEvent.click(screen.getByRole('button', { name: label }));
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
});

it.each(flows)('preserves %s on rejection and clears the error on retry', async (initialStatus, status, label, _, next, nextLabel) => {
  let failed = false;
  server.use(http.post('/api/rpc', () => {
    if (failed) return HttpResponse.json({ ok: true, result: null });
    failed = true;
    return HttpResponse.json({ ok: false, error: { message: 'wallet locked' } }, { status: 502 });
  }));
  render(<StakingControl initialStatus={initialStatus} />);
  await userEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('alert')).toHaveTextContent('wallet locked');
  expect(screen.getByRole('status')).toHaveTextContent(status);
  await userEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('button', { name: nextLabel })).toBeEnabled();
  expect(screen.getByRole('status')).toHaveTextContent(next);
  expect(screen.queryByRole('alert')).toBeNull();
});
