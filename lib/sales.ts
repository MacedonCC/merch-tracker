// Sales analysis: pure functions behind the admin-only /sales page.
//
// DEFINITION (agreed 27 Nov 2026). A sale is an `orders` row, counted by
// quantity and dated by ordered_at on the club's clock. Removed orders
// are deleted rows, so they are gone already. Paid only by default; the
// "include unpaid" toggle adds `pending`. `refunded` is never a sale,
// whatever the toggle says: the money went back.
//
// Revenue uses the price actually charged (orders.unit_price). Every row
// has one today; a missing or zero price falls back to the stock line's
// current price and is counted, so the page can say so.
//
// Channel is orders.source: `wix` is Online, `manual` is At the ground.
// A /sell sale paid by payment link stays At the ground (the manual row
// survives the merge and takes the Wix order id): the sale was made at
// the ground, only the money came through Wix. "Add order" on the Orders
// page also writes `manual` and cannot be told apart from /sell.
//
// Nothing here reads or writes the database: the page loads rows once
// and everything below runs over them in memory.

import { tidyName } from '@/lib/types';
import type { ProductRange } from '@/lib/product-range';

const CLUB_TZ = 'Australia/Melbourne';

export interface SaleSourceRow {
  id: string;
  reference: string | null;
  quantity: number;
  unit_price: number | string | null;
  payment_status: string;
  source: string;
  ordered_at: string;
  order_group: 'juniors' | 'seniors' | null;
  customer_name: string | null;
  customer_email: string | null;
  wix_order_id: string | null;
  wix_order_number: string | number | null;
  sale_id: string | null;
  stock_items: {
    name: string;
    size: string;
    category: string;
    price: number | string;
    product_range: ProductRange | null;
    non_stock: boolean;
    retired_at: string | null;
  } | null;
}

export type Channel = 'online' | 'ground';

export interface SaleLine {
  id: string;
  reference: string;
  wixOrderNumber: string;
  day: string;             // YYYY-MM-DD, club clock
  qty: number;
  unitPrice: number;
  priceFallback: boolean;  // unit_price missing: stock line's current price used
  revenue: number;
  paid: boolean;
  status: string;
  channel: Channel;
  group: 'juniors' | 'seniors' | null;
  orderKey: string;
  customerKey: string;
  customerName: string;
  email: string;
  name: string;
  size: string;
  category: string;
  range: ProductRange | null;
  fee: boolean;
  retired: boolean;
  junior: boolean;
}

// ---- Club-clock dates ---------------------------------------------------

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: CLUB_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The club's calendar date (YYYY-MM-DD) at this instant. */
export function clubDay(at: string | Date): string {
  return dayFormat.format(typeof at === 'string' ? new Date(at) : at);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday of the week containing this day. */
export function weekStart(day: string): string {
  const dow = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(day, -dow);
}

export function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

function nextMonth(day: string): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "3 Nov 2026" */
export function formatDay(day: string): string {
  return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
}

// ---- Date presets ---------------------------------------------------------

export type Preset = 'season' | 'last-season' | '30d' | 'month' | 'all' | 'custom';

export const PRESETS: { key: Preset; label: string }[] = [
  { key: 'season', label: 'This season (from 1 Aug)' },
  { key: 'last-season', label: 'Last season (1 Aug – 31 Jul)' },
  { key: '30d', label: 'Last 30 days' },
  { key: 'month', label: 'This month' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom dates' },
];

/** Inclusive from/to (YYYY-MM-DD); null means unbounded. */
export function presetRange(preset: Preset, today: string): { from: string | null; to: string | null } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  // A season runs 1 Aug to 31 Jul. Judged on the club's clock: `today`
  // is already a club day.
  const seasonStart = m >= 8 ? y : y - 1;
  switch (preset) {
    case 'season': return { from: `${seasonStart}-08-01`, to: today };
    case 'last-season': return { from: `${seasonStart - 1}-08-01`, to: `${seasonStart}-07-31` };
    case '30d': return { from: addDays(today, -29), to: today };
    case 'month': return { from: monthStart(today), to: today };
    default: return { from: null, to: null };
  }
}

// ---- Rows -----------------------------------------------------------------

export function toSaleLines(rows: SaleSourceRow[]): SaleLine[] {
  const out: SaleLine[] = [];
  for (const r of rows) {
    const s = r.stock_items;
    if (!s) continue;
    const charged = Number(r.unit_price);
    const priceFallback = !(charged > 0);
    const unitPrice = priceFallback ? Number(s.price) || 0 : charged;
    const qty = Number(r.quantity) || 0;
    const email = (r.customer_email ?? '').trim();
    const customerName = tidyName(r.customer_name ?? '');
    out.push({
      id: r.id,
      reference: r.reference ?? '',
      wixOrderNumber: r.wix_order_number == null ? '' : String(r.wix_order_number),
      day: clubDay(r.ordered_at),
      qty,
      unitPrice,
      priceFallback,
      revenue: qty * unitPrice,
      paid: r.payment_status === 'paid',
      status: r.payment_status,
      channel: r.source === 'wix' ? 'online' : 'ground',
      group: r.order_group,
      // One Wix order imports as one row per line; one /sell sale writes
      // one row per item. Either counts as a single order.
      orderKey: r.wix_order_id ? `wix:${r.wix_order_id}` : r.sale_id ? `sale:${r.sale_id}` : `row:${r.id}`,
      // Email, not name: the coach types the child, the parent pays.
      customerKey: email ? email.toLowerCase() : `name:${customerName.toLowerCase()}`,
      customerName,
      email,
      name: s.name,
      size: s.size,
      category: s.category,
      range: s.product_range,
      fee: s.non_stock,
      retired: !!s.retired_at,
      junior: /^JNR/i.test(s.size.trim()),
    });
  }
  return out;
}

// ---- Filters --------------------------------------------------------------

export interface SalesFilters {
  from: string | null;
  to: string | null;
  group: 'all' | 'juniors' | 'seniors' | 'unassigned';
  range: 'all' | ProductRange;
  sizes: 'all' | 'junior' | 'adult';
  category: string;   // '' = all
  product: string;
  size: string;
  channel: 'all' | Channel;
  unpaid: boolean;
}

/** Filters that apply to fee lines too (they have no range, size or product choice). */
export function matchesCommon(l: SaleLine, f: SalesFilters): boolean {
  if (l.status === 'refunded') return false;
  if (!l.paid && !f.unpaid) return false;
  if (f.from && l.day < f.from) return false;
  if (f.to && l.day > f.to) return false;
  if (f.group === 'unassigned' ? l.group !== null : f.group !== 'all' && l.group !== f.group) return false;
  if (f.channel !== 'all' && l.channel !== f.channel) return false;
  return true;
}

export function matchesProduct(l: SaleLine, f: SalesFilters): boolean {
  if (f.range !== 'all' && l.range !== f.range) return false;
  if (f.sizes === 'junior' && !l.junior) return false;
  if (f.sizes === 'adult' && l.junior) return false;
  if (f.category && l.category !== f.category) return false;
  if (f.product && l.name !== f.product) return false;
  if (f.size && l.size !== f.size) return false;
  return true;
}

// ---- Aggregates -----------------------------------------------------------

export interface Totals {
  units: number;
  revenue: number;
  orders: number;
  customers: number;
  lines: number;
}

export function totalsOf(lines: SaleLine[]): Totals {
  const orders = new Set<string>();
  const customers = new Set<string>();
  let units = 0;
  let revenue = 0;
  for (const l of lines) {
    units += l.qty;
    revenue += l.revenue;
    orders.add(l.orderKey);
    customers.add(l.customerKey);
  }
  return { units, revenue, orders: orders.size, customers: customers.size, lines: lines.length };
}

export interface Bucket { start: string; label: string; tooltip: string; units: number; revenue: number }

/** Every week or month from `from` to `to` inclusive, empty ones included. */
export function bucketise(lines: SaleLine[], by: 'week' | 'month', from: string, to: string): Bucket[] {
  const keyOf = by === 'week' ? weekStart : monthStart;
  const buckets: Bucket[] = [];
  const index = new Map<string, Bucket>();
  let cur = keyOf(from);
  const last = keyOf(to);
  // Guard against a runaway loop on a nonsense range.
  for (let i = 0; cur <= last && i < 2000; i++) {
    const mon = MONTHS[Number(cur.slice(5, 7)) - 1];
    const b: Bucket = by === 'week'
      ? { start: cur, label: `${Number(cur.slice(8, 10))} ${mon}`, tooltip: `Week of ${formatDay(cur)}`, units: 0, revenue: 0 }
      : { start: cur, label: `${mon} ${cur.slice(2, 4)}`, tooltip: `${mon} ${cur.slice(0, 4)}`, units: 0, revenue: 0 };
    buckets.push(b);
    index.set(cur, b);
    cur = by === 'week' ? addDays(cur, 7) : nextMonth(cur);
  }
  for (const l of lines) {
    const b = index.get(keyOf(l.day));
    if (b) { b.units += l.qty; b.revenue += l.revenue; }
  }
  return buckets;
}

export interface Group { key: string; label: string; units: number; revenue: number; orders: number }

export function groupBy(lines: SaleLine[], keyOf: (l: SaleLine) => string, labelOf: (k: string) => string = (k) => k): Group[] {
  const map = new Map<string, { units: number; revenue: number; orders: Set<string> }>();
  for (const l of lines) {
    const k = keyOf(l);
    let g = map.get(k);
    if (!g) { g = { units: 0, revenue: 0, orders: new Set() }; map.set(k, g); }
    g.units += l.qty;
    g.revenue += l.revenue;
    g.orders.add(l.orderKey);
  }
  return Array.from(map, ([key, g]) => ({ key, label: labelOf(key), units: g.units, revenue: g.revenue, orders: g.orders.size }));
}

// ---- CSV ------------------------------------------------------------------

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(lines: SaleLine[], rangeOf: (r: ProductRange | null) => string): string {
  const head = [
    'Date', 'Reference', 'Wix order', 'Customer', 'Email', 'Product', 'Size', 'Category', 'Range',
    'Group', 'Channel', 'Payment', 'Quantity', 'Unit price', 'Line total', 'Price source',
  ];
  const body = lines.map((l) => [
    l.day, l.reference, l.wixOrderNumber, l.customerName, l.email, l.name, l.size,
    l.fee ? 'Fee' : l.category, l.fee ? '' : rangeOf(l.range),
    l.group ?? 'unassigned', l.channel === 'online' ? 'Online' : 'At the ground', l.status,
    l.qty, l.unitPrice.toFixed(2), l.revenue.toFixed(2),
    l.priceFallback ? 'Current stock price (not stored on order)' : 'Charged',
  ]);
  return [head, ...body].map((r) => r.map(csvCell).join(',')).join('\r\n');
}
