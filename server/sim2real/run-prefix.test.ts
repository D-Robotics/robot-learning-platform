import { expect, it } from 'vitest';
import { matchRunPrefix } from './run-prefix.js';

it('only resolves a unique valid run prefix within the supplied account', () => {
  const first = { id: 'abcdef12-3456' };
  const second = { id: 'abcdef12-7890' };
  const runs = [first, second];
  expect(matchRunPrefix('ABCDEF12', [first])).toEqual({ run: first, ambiguous: false });
  expect(matchRunPrefix('abcdef12', runs)).toEqual({ run: null, ambiguous: true });
  expect(matchRunPrefix('abcdef12-7', runs)).toEqual({ run: second, ambiguous: false });
  for (const invalid of ['abcdef1', 'abcdef1?', '00000000']) {
    expect(matchRunPrefix(invalid, runs)).toEqual({ run: null, ambiguous: false });
  }
});
