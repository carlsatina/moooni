export interface Item {
  sku: string;
  price: number;
}

export function totalOf(items: Item[]): number {
  let total = 0;
  for (const item of items) {
    if (item.price < 0) {
      throw new RangeError(`negative price for ${item.sku}`);
    }
    total += item.price;
  }
  return total;
}
