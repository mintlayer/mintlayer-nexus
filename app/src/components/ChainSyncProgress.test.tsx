// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ChainSyncProgress from './ChainSyncProgress';

const syncing = { height: 750, syncing: true };
const bitcoin = { height: 200, headers: 500, syncing: true };

function mockFetch(mintlayer = syncing, btc = bitcoin, tip = 1000) {
  const fetch = vi.fn(async (url: string) => url === '/api/chain-tip'
    ? Response.json({ height: tip })
    : Response.json({ mintlayer, bitcoin: btc }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('chain sync progress', () => {
  it('shows both chains with independent progress and does not call the wallet or block stream', async () => {
    const fetch = mockFetch();
    render(<ChainSyncProgress initialMintlayer={syncing} bitcoinEnabled />);
    expect(await screen.findByText('75%')).toBeInTheDocument();
    expect(await screen.findByText('40%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Mintlayer node' })).toHaveAttribute('value', '75');
    expect(screen.getByRole('progressbar', { name: 'Bitcoin node' })).toHaveAttribute('value', '40');
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(['/api/chain-tip', '/api/sync-progress']);
  });

  it('does not claim 100% while Mintlayer is still syncing past a stale tip', async () => {
    mockFetch(syncing, bitcoin, 700);
    render(<ChainSyncProgress initialMintlayer={syncing} bitcoinEnabled={false} />);
    expect(await screen.findByText('Syncing')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('lets the user continue once Mintlayer is ready, even while Bitcoin is syncing', async () => {
    mockFetch({ height: 1000, syncing: false });
    render(<ChainSyncProgress initialMintlayer={syncing} bitcoinEnabled />);
    expect(await screen.findByRole('link', { name: 'Open dashboard' })).toHaveAttribute('href', '/');
    expect(await screen.findByText('40%')).toBeInTheDocument();
  });

  it('only draws the unfinished chain during initial setup', async () => {
    mockFetch(syncing, { height: 500, headers: 500, syncing: false });
    render(<ChainSyncProgress initialMintlayer={syncing} bitcoinEnabled />);
    expect(await screen.findByText('In sync')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar', { name: 'Bitcoin node' })).toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Mintlayer node' })).toHaveAttribute('value', '75');
  });
});
