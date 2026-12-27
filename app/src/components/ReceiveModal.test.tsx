// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { accountContext } from '@/lib/accounts';
import ReceiveModal from './ReceiveModal';

const context = accountContext({ wallet_id: 'active', account_names: [null, 'Savings'] }, 'testnet', new URLSearchParams());
const request = vi.fn<(_url: string, init: RequestInit) => Promise<Response>>();
const reply = (result: unknown) => Response.json({ ok: true, result });
const unused = (address: string) => ({ purpose: 'Receive', used: false, address });
const open = () => userEvent.click(screen.getByRole('button', { name: 'Receive' }));
const picker = () => screen.getByRole('combobox', { name: 'Receive into' });

function checkCall(index: number, method: 'address_show' | 'address_new', account: number) {
  const [url, init] = request.mock.calls[index];
  expect(url).toBe('/api/rpc');
  expect(init.headers).toMatchObject({
    'X-Nexus-Wallet': context.walletId, 'X-Nexus-Network': context.network, 'X-Nexus-Account': String(account),
  });
  expect(JSON.parse(String(init.body))).toEqual({
    method, params: method === 'address_show' ? { account, include_change_addresses: false } : { account },
  });
}

beforeEach(() => {
  document.body.dataset.walletId = context.walletId;
  document.body.dataset.network = context.network;
  vi.stubGlobal('fetch', request.mockReset());
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.body.dataset.walletId;
  delete document.body.dataset.network;
});

it('waits for an explicit account in all mode, allocates only there and resets on reopen', async () => {
  request.mockResolvedValueOnce(reply([{ ...unused('used'), used: true }, { ...unused('change'), purpose: 'Change' }]))
    .mockResolvedValueOnce(reply({ address: 'new-savings-address' }));
  render(<ReceiveModal context={context} />);
  await open();
  expect(request).not.toHaveBeenCalled();
  expect(picker()).toHaveValue('');
  await userEvent.selectOptions(picker(), '1');
  expect(await screen.findByText('new-savings-address')).toBeVisible();
  checkCall(0, 'address_show', 1);
  checkCall(1, 'address_new', 1);
  await userEvent.keyboard('{Escape}');
  await open();
  expect(picker()).toHaveValue('');
  expect(screen.queryByText('new-savings-address')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it('reuses an unused address and generates on the selected nonzero account', async () => {
  request.mockResolvedValueOnce(reply([unused('savings-address')])).mockResolvedValueOnce(reply({ address: 'new-savings-address' }));
  render(<ReceiveModal context={{ ...context, scope: 1 }} />);
  await open();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByText(/Savings/)).toBeVisible();
  expect(await screen.findByText('savings-address')).toBeVisible();
  checkCall(0, 'address_show', 1);
  await userEvent.click(screen.getByRole('button', { name: 'Generate new address' }));
  expect(await screen.findByText('new-savings-address')).toBeVisible();
  checkCall(1, 'address_new', 1);
});

it('opens directly for a single account', async () => {
  const single = accountContext({ wallet_id: 'active', account_names: [null] }, 'testnet', new URLSearchParams());
  request.mockResolvedValueOnce(reply([unused('single-address')]));
  render(<ReceiveModal context={single} />);
  await open();
  expect(await screen.findByText('single-address')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
  checkCall(0, 'address_show', 0);
});

it('does not allocate after switching away from an unfinished lookup', async () => {
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(reply([unused('current')]));
  render(<ReceiveModal context={context} />);
  await open();
  await userEvent.selectOptions(picker(), '1');
  await userEvent.selectOptions(picker(), '0');
  expect(await screen.findByText('current')).toBeVisible();
  await act(async () => finish(reply([])));
  expect(request).toHaveBeenCalledTimes(2);
  checkCall(0, 'address_show', 1);
  checkCall(1, 'address_show', 0);
  expect(screen.getByText('current')).toBeVisible();
});

it('ignores an old allocation even after reopening the same account', async () => {
  let finish!: (response: Response) => void;
  request.mockResolvedValueOnce(reply([])).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(reply([unused('current')]));
  render(<ReceiveModal context={{ ...context, scope: 1 }} />);
  await open();
  checkCall(1, 'address_new', 1);
  await userEvent.click(screen.getByRole('button', { name: 'Close' }));
  await open();
  expect(await screen.findByText('current')).toBeVisible();
  await act(async () => finish(reply({ address: 'stale' })));
  expect(screen.queryByText('stale')).toBeNull();
  expect(screen.getByText('current')).toBeVisible();
});

it('never retargets a fallback allocation to another document wallet', async () => {
  request.mockImplementationOnce(async () => {
    document.body.dataset.walletId = 'different';
    return reply([]);
  });
  render(<ReceiveModal context={{ ...context, scope: 1 }} />);
  await open();
  expect(await screen.findByRole('alert')).toHaveTextContent(/refresh/i);
  expect(request).toHaveBeenCalledTimes(1);
});
