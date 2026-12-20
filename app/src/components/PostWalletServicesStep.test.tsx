// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PostWalletServicesStep from './PostWalletServicesStep';
import SeedBackupStep from './SeedBackupStep';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PostWalletServicesStep (post-wallet 2-box onboarding screen)', () => {
  it('does not present an unconfirmed wallet as ready or offer automatic setup', () => {
    render(<PostWalletServicesStep walletOrigin="import" selectionUnconfirmed walletPath="/data/fixture.wallet"
      indexerAlreadyEnabled={false} bitcoinAlreadyEnabled={false} featureEnablerAvailable={true}
      isDesktop={true} defaultNetwork="mainnet" />);
    expect(screen.getByRole('alert')).toHaveTextContent('selection could not be saved');
    expect(screen.queryByTestId('onboarding-bitcoin-switch')).toBeNull();
  });

  it.each([true, false])('reflects seed storage choice: %s', (seedStored) => {
    render(<PostWalletServicesStep walletOrigin="create" seedStored={seedStored} walletPath="/data/wallet"
      indexerAlreadyEnabled={false} bitcoinAlreadyEnabled={false} featureEnablerAvailable={true}
      isDesktop={true} defaultNetwork="mainnet" />);
    expect(Boolean(screen.queryByText(/view your seed phrase later/i))).toBe(seedStored);
    expect(Boolean(screen.queryByText(/cannot show your seed phrase again/i))).toBe(!seedStored);
  });

  it('renders Indexer ON and Bitcoin OFF by default, revealing Pruned storage mode when Bitcoin is toggled ON', () => {
    render(
      <PostWalletServicesStep
        walletOrigin="create"
        walletPath="/data/mintlayer.wallet"
        indexerAlreadyEnabled={false}
        bitcoinAlreadyEnabled={false}
        featureEnablerAvailable={true}
        isDesktop={true}
        defaultNetwork="mainnet"
      />,
    );

    const indexerSwitch = screen.getByTestId('onboarding-indexer-switch');
    const bitcoinSwitch = screen.getByTestId('onboarding-bitcoin-switch');
    expect(indexerSwitch).toHaveAttribute('aria-checked', 'true');
    expect(bitcoinSwitch).toHaveAttribute('aria-checked', 'false');

    // Both boxes display explicit Pros and Cons
    expect(screen.getByText('Local Blockchain Indexer')).toBeInTheDocument();
    expect(screen.getByText('Bitcoin Node & Wallet')).toBeInTheDocument();
    expect(screen.getByText(/Pros \(Why keep it ON\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Pros \(Why turn it ON\)/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Cons & Trade-offs/i)).toHaveLength(2);

    // Desktop mode does NOT ask for a 2FA code
    expect(screen.queryByLabelText(/Authenticator code/i)).not.toBeInTheDocument();

    // Default CTA activates Indexer only (Bitcoin is opt-in)
    expect(screen.getByTestId('onboarding-continue-btn')).toHaveTextContent(
      'Activate Indexer and Go to Dashboard →',
    );

    // When user opts into Bitcoin, Pruned mode (~55 GB) is pre-selected for brand-new created wallets
    fireEvent.click(bitcoinSwitch);
    expect(bitcoinSwitch).toHaveAttribute('aria-checked', 'true');
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios[0].checked).toBe(true); // Pruned
    expect(radios[1].checked).toBe(false); // Full archival
    expect(screen.getByTestId('onboarding-continue-btn')).toHaveTextContent(
      'Activate Indexer & Bitcoin and Go to Dashboard →',
    );
  });

  it('defaults Bitcoin storage mode to Full Archival Node when importing an existing seed and opting into Bitcoin', () => {
    render(
      <PostWalletServicesStep
        walletOrigin="import"
        indexerAlreadyEnabled={false}
        bitcoinAlreadyEnabled={false}
        featureEnablerAvailable={true}
        isDesktop={true}
        defaultNetwork="mainnet"
      />,
    );

    expect(screen.getByTestId('onboarding-bitcoin-switch')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByTestId('onboarding-bitcoin-switch'));

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios[0].checked).toBe(false); // Pruned
    expect(radios[1].checked).toBe(true); // Full archival
  });

  it('navigates directly to / without calling /api/features/enable when user toggles Indexer OFF too', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const onNavigate = vi.fn();

    render(
      <PostWalletServicesStep
        walletOrigin="create"
        indexerAlreadyEnabled={false}
        bitcoinAlreadyEnabled={false}
        featureEnablerAvailable={true}
        isDesktop={true}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByTestId('onboarding-indexer-switch'));

    expect(screen.getByTestId('onboarding-continue-btn')).toHaveTextContent('Continue to Dashboard →');
    fireEvent.click(screen.getByTestId('onboarding-continue-btn'));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledWith('/');
  });

  it('activates both services in a single batch POST on desktop when user opts into Bitcoin', async () => {
    const now = Date.now();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/features/enable') {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          services: [
            { service: 'indexer' },
            { service: 'bitcoin', network: 'mainnet', pruned: true },
          ],
        });
        return new Response(JSON.stringify({ ok: true, queued: true, services: ['indexer', 'bitcoin'] }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/features/status') {
        return Response.json({
          ok: true,
          available: true,
          services: {
            indexer: { enabled: true, pending: false, lastResult: { ok: true, at: now } },
            bitcoin: { enabled: true, pending: false, lastResult: { ok: true, at: now } },
          },
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onNavigate = vi.fn();

    render(
      <PostWalletServicesStep
        walletOrigin="create"
        indexerAlreadyEnabled={false}
        bitcoinAlreadyEnabled={false}
        featureEnablerAvailable={true}
        isDesktop={true}
        defaultNetwork="mainnet"
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByTestId('onboarding-bitcoin-switch'));
    fireEvent.click(screen.getByTestId('onboarding-continue-btn'));

    await waitFor(
      () => {
        expect(onNavigate).toHaveBeenCalledWith('/');
      },
      { timeout: 3000 },
    );
  });

  it('requires a single 2FA code in Docker mode when at least one service is ON', async () => {
    const now = Date.now();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/features/enable') {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          services: [{ service: 'indexer' }],
          totp_code: '654321',
        });
        return new Response(JSON.stringify({ ok: true, queued: true, services: ['indexer'] }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return Response.json({
        ok: true,
        available: true,
        services: {
          indexer: { enabled: true, pending: false, lastResult: { ok: true, at: now } },
          bitcoin: { enabled: false, pending: false, lastResult: null },
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onNavigate = vi.fn();

    render(
      <PostWalletServicesStep
        walletOrigin="upload"
        indexerAlreadyEnabled={false}
        bitcoinAlreadyEnabled={false}
        featureEnablerAvailable={true}
        isDesktop={false}
        defaultNetwork="mainnet"
        onNavigate={onNavigate}
      />,
    );

    // Default already has Indexer ON and Bitcoin OFF
    const totpInput = screen.getByLabelText(/Authenticator code/i);
    expect(screen.getByTestId('onboarding-continue-btn')).toBeDisabled();

    fireEvent.change(totpInput, { target: { value: '654321' } });
    expect(screen.getByTestId('onboarding-continue-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('onboarding-continue-btn'));

    await waitFor(
      () => {
        expect(onNavigate).toHaveBeenCalledWith('/');
      },
      { timeout: 4000 },
    );
  });

  it('transitions smoothly from SeedBackupStep verification into the 2-box onboarding screen', () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const words = mnemonic.split(' ');

    render(
      <SeedBackupStep
        mnemonic={mnemonic}
        walletPath="/data/mintlayer.wallet"
        postServices={{
          walletOrigin: 'create',
          walletPath: '/data/mintlayer.wallet',
          indexerAlreadyEnabled: false,
          bitcoinAlreadyEnabled: false,
          featureEnablerAvailable: true,
          isDesktop: true,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /I've written it down/i }));

    // Fill the 4 randomly selected word positions
    const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
    expect(inputs).toHaveLength(4);
    for (const input of inputs) {
      const match = /Word (\d+) of/.exec(input.getAttribute('aria-label') ?? '');
      const oneBasedIdx = Number(match?.[1] ?? 1);
      fireEvent.change(input, { target: { value: words[oneBasedIdx - 1] } });
    }

    fireEvent.click(screen.getByRole('button', { name: /Verify/i }));

    // Now on the 2-box post-wallet services onboarding screen!
    expect(screen.getByText('Choose Your Local Node Services')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-indexer-switch')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('onboarding-bitcoin-switch')).toHaveAttribute('aria-checked', 'false');
  });
});
