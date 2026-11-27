// A product's range: which line of the club's gear it belongs to.
// Stored per stock_items row (stock_items.product_range, migration
// 20261127000001) but it is a property of the PRODUCT, so every size of
// one name carries the same value: the Stock page's Adjust modal writes
// it across all sizes of the name at once, and wix-import gives a new
// size the value its siblings already hold.
//
// Admin-only, enforced in check_stock_item_update(). Null on non-stock
// lines (fees), which have no range.
//
// Separate from the Sales page's Junior/Adult "Sizes" filter, which is
// derived from the size itself: several Men's lines also come in JNR
// sizes, and a junior buying one is still buying the Men's line.

export type ProductRange = 'mens' | 'womens' | 'unisex_kids';

export const PRODUCT_RANGES: { key: ProductRange; label: string }[] = [
  { key: 'mens', label: "Men's" },
  { key: 'womens', label: "Women's" },
  { key: 'unisex_kids', label: 'Unisex/Kids' },
];

export function rangeLabel(r: string | null | undefined): string {
  return PRODUCT_RANGES.find((x) => x.key === r)?.label ?? 'Not set';
}

export function isProductRange(v: unknown): v is ProductRange {
  return PRODUCT_RANGES.some((x) => x.key === v);
}

// Only consulted for a line being CREATED with no sibling sizes to copy
// from; it never reclassifies an existing product. Women's is tested
// before men's for readability only — "\bmen" cannot match inside
// "women" anyway, as there is no word boundary between o and m.
// "White Playing Shirt" is Men's (the committee's call, 27 Nov 2026) but
// the name does not say so; that row was set by the migration, and any
// new size of it inherits from its siblings rather than coming here.
export function guessRange(name: string): ProductRange {
  const n = name.toLowerCase();
  if (/\bwomen'?s\b|\bgirl'?s\b|\bladies\b/.test(n)) return 'womens';
  if (/\bmen'?s\b/.test(n)) return 'mens';
  return 'unisex_kids';
}
