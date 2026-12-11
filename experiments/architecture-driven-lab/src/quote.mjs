import { price } from './pricing-policy.mjs';
export function quote(cents,loyal=false) {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 100000000) throw new RangeError('invalid cents');
  return price(cents,loyal);
}
