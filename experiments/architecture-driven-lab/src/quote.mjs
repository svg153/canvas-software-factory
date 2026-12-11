import { tax } from './tax.mjs';
export function quote(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 100000000) throw new RangeError('invalid cents');
  return cents + tax(cents);
}
