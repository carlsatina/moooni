import { totalOf, type Item } from './cart';

export function checkout(items: Item[]): string {
  const amount = totalOf(items);
  return `charged ${amount}`;
}

export function onPayClicked(): string {
  return checkout([
    { sku: 'A-1', price: 10 },
    { sku: 'B-2', price: -5 },
  ]);
}
