// Keep the original form, submitter and encoding intact (including file uploads).
export function bindActionDialog(dialog: HTMLDialogElement, trigger: HTMLButtonElement) {
  const form = dialog.querySelector('form')!;
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.addEventListener('click', () => {
    if (!dialog.open) dialog.showModal();
  });
  dialog.querySelectorAll('[data-cancel]').forEach(button => button.addEventListener('click', () => dialog.close()));
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    form.reset();
    form.querySelectorAll('input[name="totp_code"], textarea[name="mnemonic"]').forEach(field => {
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = '';
    });
    delete form.dataset.sending;
  });
  dialog.addEventListener('submit', event => {
    if (event.defaultPrevented) return; // AJAX actions handle their own completion.
    if (form.dataset.sending) { event.preventDefault(); return; }
    form.dataset.sending = 'true';
    // A download leaves this document open. Wait until the browser has serialized the POST.
    if (form.getAttribute('action') === '/api/wallet-download') setTimeout(() => dialog.close(), 0);
  });
  if (dialog.hasAttribute('data-open-on-load')) dialog.showModal();
}
