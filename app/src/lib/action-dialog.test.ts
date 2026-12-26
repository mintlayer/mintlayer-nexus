// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { bindActionDialog } from './action-dialog';

afterEach(() => document.body.replaceChildren());

function fixture() {
  document.body.innerHTML = `<button id="open">Open</button><dialog><form method="post">
    <input type="hidden" name="wallet_id" value="original"><input name="totp_code" required>
    <button type="submit">Submit</button></form><button type="button" data-cancel>Cancel</button></dialog>`;
  const dialog = document.querySelector('dialog')!;
  const trigger = document.querySelector('button')!;
  const form = document.querySelector('form')!;
  const code = form.querySelector<HTMLInputElement>('[name=totp_code]')!;
  dialog.showModal = vi.fn(() => { dialog.open = true; });
  dialog.close = vi.fn(() => { dialog.open = false; dialog.dispatchEvent(new Event('close')); });
  bindActionDialog(dialog, trigger);
  trigger.click();
  return { dialog, trigger, form, code };
}

it('opens on demand, clears cancelled input and keeps the wallet binding', () => {
  const {dialog, trigger, form, code} = fixture();
  expect(dialog.open).toBe(true);
  code.value = '123456';
  dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.click();
  expect(dialog.open).toBe(false);
  trigger.click();
  expect(code.value).toBe('');
  expect(new FormData(form).get('wallet_id')).toBe('original');
});

it('preserves successful form fields during submission and rejects a duplicate', () => {
  const {form, code} = fixture();
  code.value = '123456';
  const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  expect(submit()).toBe(true);
  expect(new FormData(form).get('totp_code')).toBe('123456');
  expect(submit()).toBe(false);
});
