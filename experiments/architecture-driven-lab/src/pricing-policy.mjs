import { tax } from './tax.mjs';
export function price(cents,loyal) {
  const discounted = loyal ? Math.round(cents * 0.9) : cents;
  return discounted + tax(discounted);
}
