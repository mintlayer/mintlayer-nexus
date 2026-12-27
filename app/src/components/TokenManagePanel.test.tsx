// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TokenManagePanel from './TokenManagePanel';

const tokenManage = vi.hoisted(() => vi.fn());
vi.mock('@/lib/token-manage-client', () => ({ tokenManage }));
vi.mock('@/lib/client-rpc', () => ({ rpc: async (method: string) => method === 'node_get_tokens_info' ? [{
  type: 'FungibleToken', content: {
    token_ticker: { text: 'TEST' }, number_of_decimals: 2, metadata_uri: { text: '' },
    circulating_supply: { atoms: '123' }, total_supply: { type: 'Lockable' }, is_locked: false,
    frozen: { type: 'NotFrozen' }, authority: 'fixture',
  },
}] : [] }));
afterEach(cleanup);

it('shows one action at a time and discards the previous code when switching token operations', async () => {
  render(<TokenManagePanel account={2} tokenId="fixture" onClose={vi.fn()} onRefresh={vi.fn()} />);
  const mint = await screen.findByRole('button', { name: 'Mint new tokens' });
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(mint);
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Unmint tokens' }));
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  expect(mint).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(screen.getByRole('button', { name: 'Token permissions and metadata' }));
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Change authority' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getAllByLabelText('Authenticator code')).toHaveLength(1);
});

it('locks supply with the selected account_index', async () => {
  tokenManage.mockResolvedValue({ ok: false, error: 'fixture rejection' });
  render(<TokenManagePanel account={2} tokenId="fixture" onClose={vi.fn()} onRefresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lock supply' }));
  fireEvent.change(screen.getByLabelText(/Type LOCK to confirm/), { target: { value: 'LOCK' } });
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Lock Supply Permanently' }));
  await waitFor(() => expect(tokenManage).toHaveBeenCalledWith('token_lock_supply', {
    account_index: 2, token_id: 'fixture', options: {},
  }, '123456'));
});
