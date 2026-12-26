const paths = {
  close: 'M6 6l12 12M6 18 18 6',
  check: 'm4 12 5 5L20 6',
  favourite: 'm12 3 2.8 5.8 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z',
  expand: 'm6 9 6 6 6-6',
};

export function ActionIcon({ name, filled = false }: { name: keyof typeof paths; filled?: boolean }) {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
