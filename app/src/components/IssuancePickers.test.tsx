// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import IssueNFTModal from './IssueNFTModal';
import IssueTokenModal from './IssueTokenModal';

const rpc = vi.hoisted(() => vi.fn(async () => []));
vi.mock('@/lib/client-rpc', () => ({ rpc }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); rpc.mockClear(); });

it('prevents manual hash overrides and submission while hashing a selected file', () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  render(<IssueNFTModal account={2} ipfsEnabled onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Expert' }));
  const file = new File(['pending'], 'fixture.png');
  Object.defineProperty(file, 'arrayBuffer', { value: () => new Promise(() => {}) });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  const digest = document.getElementById('media-hash-sha-256-hex') as HTMLInputElement;
  fireEvent.submit(digest.closest('form')!);
  expect(confirm).not.toHaveBeenCalled();
  expect(digest.readOnly || digest.disabled).toBe(true);
});

it('keeps expert metadata local until an authorized mint', () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  render(<IssueTokenModal account={2} ipfsEnabled onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Expert' }));
  fireEvent.change(screen.getByLabelText('Upload token metadata'), { target: { files: [new File(['{}'], 'fixture.json')] } });
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByText('fixture.json')).toBeInTheDocument();
  const consent = screen.getByRole('checkbox', { name: /Publish the selected files/ });
  fireEvent.click(consent);
  expect(consent).toBeChecked();
  fireEvent.change(screen.getByLabelText('Upload token metadata'), { target: { files: [new File(['{}'], 'other.json')] } });
  expect(consent).not.toBeChecked();
  fireEvent.submit(consent.closest('form')!);
  expect(send).not.toHaveBeenCalled();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
});

it.each([IssueNFTModal, IssueTokenModal])('keeps file controls focusable in both issuance modes', Modal => {
  render(<Modal account={2} ipfsEnabled onClose={() => {}} />);
  expect(rpc).toHaveBeenCalledWith('address_show', { account: 2, include_change_addresses: false });
  for (const expert of [false, true]) {
    if (expert) fireEvent.click(screen.getByRole('button', { name: 'Expert' }));
    const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of Array.from(inputs)) {
      expect(input).not.toHaveClass('hidden');
      expect(input).toHaveAccessibleName();
      expect(input.closest('label')).toHaveClass('focus-within:ring-2');
      input.focus();
      expect(input).toHaveFocus();
    }
  }
});
