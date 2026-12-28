// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import StakingAmount from './StakingAmount';

it.each([
  ['0', '0', '0'], ['1', '<0.01', '0.00000000001'], ['999999999', '<0.01', '0.00999999999'],
  ['99999500000000', '1,000', '999.995'], ['12345678901234567891', '123,456,789.01', '123,456,789.01234567891'],
])('shows a compact amount without losing atoms: %s', (atoms, short, exact) => {
  const { container } = render(<StakingAmount atoms={atoms} />);
  expect(container.querySelector('[data-compact]')?.textContent).toBe(`${short} ML`);
  expect(container.querySelector('[data-exact]')?.textContent).toBe(`${exact} ML`);
});
