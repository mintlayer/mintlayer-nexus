export function PublicationConsent({ checked, onChange, disabled }: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className="mb-4 flex cursor-pointer items-start gap-3 text-sm text-amber-200">
      <input type="checkbox" name="publish" required checked={checked} disabled={disabled}
        onChange={e => onChange(e.target.checked)} className="mt-1 size-4 shrink-0 accent-mint-600" />
      <span>Publish the selected files and metadata to public IPFS. They may remain public even if minting fails.</span>
    </label>
  );
}
