'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { createClient } from '@/lib/supabase-client';
import { PRODUCT_RANGES, guessRange, isProductRange, type ProductRange } from '@/lib/product-range';
import { projectRestock } from '@/lib/restock';
import type { MemberPermissions } from '@/lib/member';
import { buildPaymentMessage, copyText, linkSharedLabel, sizedProductUrl } from '@/lib/payment-message';
import CopyIcon from '@/components/CopyIcon';

// A small "..." menu for a row's secondary actions — Remove today,
// anything else later — kept separate from the one visible primary
// action per row (Mark paid / Hand over / Undo).
//
// The menu is portalled to <body> and positioned fixed against the
// viewport, so no card or table (the Orders card has overflow: hidden)
// can clip it. It opens downwards, flips up only when it doesn't fit
// below the visible screen but does fit above, and otherwise takes the
// larger side with a capped height and scrolls inside.
const MENU_GAP = 4;
const MENU_MARGIN = 8;

interface MenuPos { top: number; right: number; maxHeight?: number }

function RowMenu({ actions }: { actions: { label: string; icon?: ReactNode; onClick: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Measured before paint (menu rendered hidden first), so no jump.
  useLayoutEffect(() => {
    if (!open || !ref.current || !menuRef.current) { setPos(null); return; }
    const btn = ref.current.getBoundingClientRect();
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const vw = document.documentElement.clientWidth;
    const menuHeight = menuRef.current.scrollHeight;
    const right = Math.max(MENU_MARGIN, vw - btn.right);
    const spaceBelow = vh - btn.bottom - MENU_GAP - MENU_MARGIN;
    const spaceAbove = btn.top - MENU_GAP - MENU_MARGIN;
    if (menuHeight <= spaceBelow) {
      setPos({ top: btn.bottom + MENU_GAP, right });
    } else if (menuHeight <= spaceAbove) {
      setPos({ top: btn.top - MENU_GAP - menuHeight, right });
    } else if (spaceBelow >= spaceAbove) {
      setPos({ top: btn.bottom + MENU_GAP, right, maxHeight: Math.max(spaceBelow, 88) });
    } else {
      setPos({ top: MENU_MARGIN, right, maxHeight: spaceAbove });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: Event) {
      const t = e.target as Node;
      if (ref.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    }
    // A fixed menu would drift away from its row on scroll, so close it.
    function onScroll(e: Event) {
      if (menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(false); }
    function close() { setOpen(false); }
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown, { passive: true });
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  if (actions.length === 0) return null;

  return (
    <div className="row-menu-wrap" ref={ref}>
      <button
        type="button"
        className="row-menu-btn"
        aria-label="More actions"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        ⋯
      </button>
      {open && createPortal(
        <div
          className="row-menu"
          role="menu"
          ref={menuRef}
          style={{
            top: pos?.top ?? 0,
            right: pos?.right ?? 0,
            maxHeight: pos?.maxHeight,
            overflowY: pos?.maxHeight ? 'auto' : undefined,
            visibility: pos ? 'visible' : 'hidden',
          }}
        >
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              className="row-menu-item"
              onClick={() => { setOpen(false); a.onClick(); }}
            >
              {a.icon}
              {a.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

export type Section = 'stock' | 'restock' | 'orders';

// Must stay in step with guessCategory() in app/api/wix-import, which
// assigns one of these to any line it creates. A category the dropdown
// does not list would be invisible to the Stock page filter.
const CATEGORIES = ['T-Shirt', 'Hoodie', 'Jacket', 'Shorts', 'Pants', 'Cap', 'Hat', 'Beanie', 'Other'];
const SIZES = ['JNR8', 'JNR10', 'JNR12', 'JNR14', 'JNR16', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL',
  'L6', 'L8', 'L10', 'L12', 'L14', 'L16', 'L18',
  'Small', 'Medium', 'Large', 'One size'];

interface StockRow {
  id: string;
  name: string;
  category: string;
  size: string;
  price: number;
  on_hand: number;
  low_stock_alert: number;
  committed: number;
  available: number;
  shortfall: number;
  stock_status: 'ok' | 'low' | 'out' | 'oversold';
  wix_product_id: string | null;
}

interface OrderRow {
  id: string;
  reference: string;
  customer_name: string;
  customer_email: string | null;
  stock_item_id: string | null;
  given_stock_item_id: string | null;
  quantity: number;
  unit_price: number;
  payment_status: 'pending' | 'paid' | 'refunded';
  distributed_at: string | null;
  handed_over_by: string | null;
  handover_note: string | null;
  // Handed over without a stock deduction (migration 20261106000003).
  handover_no_stock?: boolean;
  source: 'manual' | 'wix';
  payment_method?: 'cash' | 'online' | 'unknown';
  email_sent_at?: string | null;
  email_error?: string | null;
  // Payment message copied or shared instead of emailed (migration
  // 20261023000001).
  link_shared_at?: string | null;
  link_shared_via?: 'copied' | 'shared' | null;
  ordered_at: string;
  notes: string | null;
  // Who manages the handover; null = unassigned. A label only - see
  // migration 20261015000003. Nothing that touches stock, payment or
  // handover reads it.
  order_group: OrderGroupName | null;
  // Display and search only (migration 20261015000004).
  wix_order_number: string | null;
  // Shared by the rows of one /sell checkout (migration 20261105000002).
  // Only the payment email and message read it.
  sale_id?: string | null;
  stock_items?: { name: string; size: string; wix_product_url?: string | null; wix_variant_id?: string | null; non_stock?: boolean } | null;
  // Only present when a different size was handed over than was
  // ordered — see "Hand over a different size" below.
  given_item?: { name: string; size: string } | null;
}

const money = (n: number) =>
  new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(n);

const formatDate = (iso: string) => new Date(iso).toLocaleDateString('en-AU');

// Item name with its size as a small trailing pill, so a long product
// name doesn't swallow the size.
const itemLabel = (item: { name: string; size: string } | null | undefined) =>
  item ? (
    <>
      {item.name} <span className="size-pill">{item.size}</span>
    </>
  ) : '—';

// Same as itemLabel, but when a different size was handed over than
// was ordered, shows both: "Product JNR12 → JNR14" rather than
// silently showing only one of them.
const orderItemLabel = (o: OrderRow) => {
  if (o.given_item && o.given_stock_item_id && o.given_stock_item_id !== o.stock_item_id) {
    return (
      <>
        {o.stock_items?.name ?? o.given_item.name}{' '}
        <span className="size-pill">{o.stock_items?.size}</span>
        {' → '}
        <span className="size-pill">{o.given_item.size}</span>
      </>
    );
  }
  return itemLabel(o.stock_items);
};

// ---- Stock matrix ---------------------------------------------------
// The Stock page is one row per product and one column per size, so the
// whole cupboard reads as a single grid: scan a column to compare a
// size across products, scan a row to see one product's spread.

// Fixed column order. Stock rows store size as free text, so each is
// normalised onto one of these by sizeColumn(); anything unrecognised
// lands in a trailing Other column rather than being dropped — the grid
// must never hide stock.
const SIZE_COLUMNS = ['JNR8', 'JNR10', 'JNR12', 'JNR14', 'JNR16', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL',
  'L6', 'L8', 'L10', 'L12', 'L14', 'L16', 'L18',
  'One size'];
const OTHER_COLUMN = 'Other';
const MATRIX_COLUMNS = [...SIZE_COLUMNS, OTHER_COLUMN];

const CANONICAL_SIZES = new Map(SIZE_COLUMNS.map((c) => [c.toLowerCase(), c]));
const SIZE_ALIASES: Record<string, string> = {
  small: 'S',
  medium: 'M',
  large: 'L',
  'one size fits all': 'One size',
};

function sizeColumn(size: string): string {
  const key = size.trim().toLowerCase().replace(/\s+/g, ' ');
  return CANONICAL_SIZES.get(key) ?? SIZE_ALIASES[key] ?? OTHER_COLUMN;
}

// Worst-first: a product with an oversold size outranks one that is
// merely out, which outranks low. Also the row sort order.
const STATUS_RANK: Record<StockRow['stock_status'], number> = { oversold: 0, out: 1, low: 2, ok: 3 };

interface StockGroup {
  key: string;
  name: string;
  category: string;
  rows: StockRow[];
  // Column -> the stock lines in it. Usually one, but two rows can
  // normalise onto the same column (e.g. "Small" and "S"), and Other can
  // hold several — every line keeps its own clickable entry.
  cells: Map<string, StockRow[]>;
  onHand: number;
  owed: number;
  worst: StockRow['stock_status'];
}

function groupStock(rows: StockRow[]): StockGroup[] {
  const map = new Map<string, StockRow[]>();
  for (const r of rows) {
    const key = r.name.trim();
    const list = map.get(key);
    if (list) list.push(r);
    else map.set(key, [r]);
  }

  return Array.from(map.entries()).map(([key, rows]) => {
    const cells = new Map<string, StockRow[]>();
    for (const r of rows) {
      const col = sizeColumn(r.size);
      const list = cells.get(col);
      if (list) list.push(r);
      else cells.set(col, [r]);
    }
    cells.forEach((list) => list.sort((a, b) => a.size.localeCompare(b.size)));

    return {
      key,
      name: key,
      category: rows[0].category,
      rows,
      cells,
      onHand: rows.reduce((n, s) => n + s.on_hand, 0),
      owed: rows.reduce((n, s) => n + s.committed, 0),
      worst: rows.reduce<StockRow['stock_status']>(
        (w, s) => (STATUS_RANK[s.stock_status] < STATUS_RANK[w] ? s.stock_status : w),
        'ok'
      ),
    };
  });
}

// Each order has two independent facts — paid or not, handed over or
// not — which is four combinations, and each one is now a named state:
//
//   not paid, not handed over  -> unpaid            (chase the money)
//   paid,     not handed over  -> ready | waiting   (depending on stock)
//   not paid, handed over      -> owing             (they have it, chase the money)
//   paid,     handed over      -> done
//
// PAYMENT IS TESTED BEFORE HANDOVER, and that order matters. This used
// to read `if (o.distributed_at) return 'done'` first, which filed an
// unpaid-but-handed-over order under "nothing to do" — precisely the
// debt most worth chasing. Nothing could create that combination until
// /sell grew a "taking it now" option, so it never showed up in the
// data; it would have the moment the option shipped.
//
// 'refunded' counts as not paid here, same as 'pending'. Nothing in the
// app sets it, so this is theoretical, but a refunded order that was
// handed over now reads as owing rather than done.
// 'fee': an order on a non-stock line (stock_items.non_stock). Record
// keeping only - it is never Ready, Waiting, Unpaid or Has gear, never
// joins the stock queue below, and is listed only under the Fees switch.
type OrderState = 'unpaid' | 'owing' | 'ready' | 'waiting' | 'done' | 'fee';

const isFeeOrder = (o: OrderRow) => o.stock_items?.non_stock === true;

// Ready vs waiting is a question about a QUEUE, not about one order,
// so the whole list is classified at once rather than each row on its
// own. The previous version asked "is there enough on hand for this
// order?" independently for every row, which meant two orders for the
// same size both read as Ready off a single garment: the first person
// to arrive would take it and the second would find an empty cupboard
// and a screen still promising it was there.
//
// Stock is allocated oldest order first. Each paid, not-yet-handed-over
// order claims what it needs from what is left after every earlier
// order for the same size, so exactly as many rows say Ready as there
// are garments to satisfy them. Ties break on id so the order is
// stable between renders.
//
// "Hand over all" needs no separate rule: it is built from the rows
// already classified Ready, so it can only ever hand over what has
// actually been allocated.
function classifyOrders(
  orders: OrderRow[],
  byId: Map<string, StockRow>
): Map<string, OrderState> {
  const states = new Map<string, OrderState>();
  const queue: OrderRow[] = [];

  for (const o of orders) {
    if (isFeeOrder(o)) { states.set(o.id, 'fee'); continue; }
    const paid = o.payment_status === 'paid';
    if (o.distributed_at) states.set(o.id, paid ? 'done' : 'owing');
    else if (!paid) states.set(o.id, 'unpaid');
    else queue.push(o);
  }

  queue.sort((a, b) => {
    const t = new Date(a.ordered_at).getTime() - new Date(b.ordered_at).getTime();
    return t !== 0 ? t : a.id.localeCompare(b.id);
  });

  const remaining = new Map<string, number>();
  for (const o of queue) {
    const key = o.stock_item_id ?? '';
    if (!remaining.has(key)) {
      const s = o.stock_item_id ? byId.get(o.stock_item_id) : null;
      remaining.set(key, s ? s.on_hand : 0);
    }
    const left = remaining.get(key) ?? 0;
    if (left >= o.quantity) {
      states.set(o.id, 'ready');
      remaining.set(key, left - o.quantity);
    } else {
      states.set(o.id, 'waiting');
    }
  }

  return states;
}

// Ordered so the two money-chasing states sit together on the left and
// the two stock-handling states in the middle.
// Ordered by what someone opening the page actually does: hand things
// over first, chase stock, then chase money, with Done and All at the
// end as lookups rather than work. Six of them, which is why the row is
// a 6-up grid on desktop and 3 x 2 on a phone rather than a wrapping
// flex line that reflows differently at every width.
const CHIPS: { key: 'all' | Exclude<OrderState, 'fee'>; label: string }[] = [
  { key: 'ready', label: 'Ready' },
  { key: 'waiting', label: 'Waiting on stock' },
  { key: 'unpaid', label: 'Unpaid' },
  { key: 'owing', label: 'Has gear, unpaid' },
  { key: 'done', label: 'Done' },
  { key: 'all', label: 'All' },
];

type OrderGroupName = 'juniors' | 'seniors';
type GroupFilter = 'juniors' | 'seniors' | 'unassigned' | 'all' | 'fees';

// U+00AD in 'Unassigned' is a soft hyphen: on a 320px phone "Unassigned" cannot fit a
// fifth of the row, so it may break as "Un-/assigned" (see globals.css).
const GROUP_FILTERS: { key: GroupFilter; label: string }[] = [
  { key: 'juniors', label: 'Juniors' },
  { key: 'seniors', label: 'Seniors' },
  { key: 'fees', label: 'Fees' },
  { key: 'unassigned', label: 'Un­assigned' },
  { key: 'all', label: 'All' },
];

const GROUP_FILTER_KEY = 'ordersGroupFilter';

// Fee orders live under Fees and nowhere else, so Juniors / Seniors /
// Unassigned / All stay a list of gear.
function inGroup(o: OrderRow, f: GroupFilter): boolean {
  if (f === 'fees') return isFeeOrder(o);
  if (isFeeOrder(o)) return false;
  if (f === 'all') return true;
  if (f === 'unassigned') return o.order_group == null;
  return o.order_group === f;
}

// The small tags under a row's date: Juniors/Seniors and the Wix order
// number. Shared by the list and the grouped Ready view so the two
// cannot drift.
function OrderTags({ o, saleSize = 1 }: { o: OrderRow; saleSize?: number }) {
  if (!o.order_group && !o.wix_order_number && saleSize < 2) return null;
  return (
    <div className="order-tags">
      {o.order_group && (
        <span className={`order-tag order-tag-${o.order_group}`}>
          {o.order_group === 'juniors' ? 'Juniors' : 'Seniors'}
        </span>
      )}
      {o.wix_order_number && <span className="order-tag">Wix #{o.wix_order_number}</span>}
      {saleSize > 1 && <span className="order-tag">Sale of {saleSize}</span>}
    </div>
  );
}

interface OrderGroup {
  key: string;
  name: string;
  email: string | null;
  items: OrderRow[];
}

// Groups ready-to-hand-over orders by customer so one visit collects
// everything they're owed. A group of one renders identically to a
// plain row (see the Ready view below) — this only changes how many
// item lines and whether the button says "all".
function customerKey(o: OrderRow): string {
  return `${o.customer_name.trim().toLowerCase()}|${(o.customer_email ?? '').trim().toLowerCase()}`;
}

function groupByCustomer(orders: OrderRow[]): OrderGroup[] {
  const map = new Map<string, OrderGroup>();
  for (const o of orders) {
    const key = customerKey(o);
    const existing = map.get(key);
    if (existing) existing.items.push(o);
    else map.set(key, { key, name: o.customer_name, email: o.customer_email, items: [o] });
  }
  return Array.from(map.values());
}

export default function TrackerSection({
  section,
  userEmail,
  role,
  permissions,
}: {
  section: Section;
  userEmail: string;
  role: 'admin' | 'helper';
  permissions: MemberPermissions;
}) {
  const isAdmin = role === 'admin';
  const canEditStock = permissions.can_adjust_stock || permissions.can_change_prices || permissions.can_change_targets;
  const supabase = useMemo(() => createClient(), []);
  const [stock, setStock] = useState<StockRow[]>([]);
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<'item' | 'order' | 'edit' | 'handover' | 'substitute' | null>(null);
  const [editing, setEditing] = useState<StockRow | null>(null);
  const [handoverForm, setHandoverForm] = useState<{ ids: string[]; date: string; initials: string; note: string; noStock?: boolean } | null>(null);
  const [substituteForm, setSubstituteForm] = useState<{
    id: string; date: string; initials: string; note: string; options: StockRow[]; givenId: string;
  } | null>(null);
  const [message, setMessage] = useState('');

  const [search, setSearch] = useState('');
  const [cat, setCat] = useState('');
  const [level, setLevel] = useState('');
  const [orderSearch, setOrderSearch] = useState('');
  const [orderChip, setOrderChip] = useState<'all' | Exclude<OrderState, 'fee'>>('ready');
  // Remembered per device. Read after mount so the server render and
  // the first client render agree; storage can be missing or throw.
  const [groupFilter, setGroupFilterState] = useState<GroupFilter>('all');
  useEffect(() => {
    try {
      const saved = localStorage.getItem(GROUP_FILTER_KEY);
      if (saved && GROUP_FILTERS.some((g) => g.key === saved)) setGroupFilterState(saved as GroupFilter);
    } catch {}
  }, []);
  function setGroupFilter(f: GroupFilter) {
    setGroupFilterState(f);
    try { localStorage.setItem(GROUP_FILTER_KEY, f); } catch {}
  }
  const [listedAt, setListedAt] = useState<Map<string, string | null>>(new Map());
  const [retired, setRetired] = useState<Set<string>>(new Set());
  // stock_items.product_range by row id. Not on stock_overview, so it
  // rides along with the other stock_items-only columns below.
  const [rangeById, setRangeById] = useState<Map<string, ProductRange | null>>(new Map());
  const [showNoHistory, setShowNoHistory] = useState(false);
  const [pushing, setPushing] = useState(false);
  // Persistent, unlike flash(): a push result must not vanish after
  // four seconds while the person is still reading it.
  const [pushSummary, setPushSummary] = useState<string | null>(null);

  async function load() {
    // wix_listed_at lives on stock_items, not on the stock_overview
    // view, so it is fetched alongside and merged by id rather than
    // reshaping the view.
    const [{ data: s }, { data: o }, { data: listed }] = await Promise.all([
      supabase.from('stock_overview').select('*').order('name').order('size'),
      supabase
        .from('orders')
        // Two FKs from orders to stock_items now (stock_item_id,
        // given_stock_item_id), so both embeds need an explicit hint —
        // PostgREST refuses an ambiguous embed even when only one is
        // requested.
        .select('*, stock_items!stock_item_id(name, size, wix_product_url, wix_variant_id, non_stock), given_item:stock_items!given_stock_item_id(name, size)')
        .order('ordered_at', { ascending: false }),
      supabase.from('stock_items').select('id, wix_listed_at, retired_at, non_stock, product_range'),
    ]);
    setStock((s as StockRow[]) ?? []);
    setOrders((o as OrderRow[]) ?? []);
    const meta = (listed ?? []) as Array<{
      id: string; wix_listed_at: string | null; retired_at: string | null; non_stock: boolean;
      product_range: ProductRange | null;
    }>;
    setRangeById(new Map(meta.map((r) => [r.id, r.product_range])));
    setListedAt(new Map(meta.map((r) => [r.id, r.wix_listed_at])));
    // Non-stock lines (fees) are hidden exactly where retired lines are:
    // Stock grid and totals, Restock, Add order. Their orders still
    // resolve through byId, which is built from the unfiltered list.
    setRetired(new Set(meta.filter((r) => r.retired_at || r.non_stock).map((r) => r.id)));
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  // A phone keeps the page alive in the background, so without this the
  // lists stay as they were when the app was last opened. Refetch when the
  // tab becomes visible or the page is restored from the back/forward
  // cache. visibilitychange and pageshow can fire together, hence the
  // in-flight guard.
  const refreshing = useRef(false);
  useEffect(() => {
    async function refresh() {
      if (document.visibilityState !== 'visible' || refreshing.current) return;
      refreshing.current = true;
      try { await load(); } finally { refreshing.current = false; }
    }
    function onPageShow(e: PageTransitionEvent) { if (e.persisted) refresh(); }
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  function flash(t: string) {
    setMessage(t);
    setTimeout(() => setMessage(''), 4000);
  }

  // ---- Actions -------------------------------------------------------
  async function addItem(form: HTMLFormElement) {
    const f = new FormData(form);
    const name = String(f.get('name') ?? '').trim();
    if (!name) return flash('Item name is required.');

    // Range is per product: a new size of an existing name takes the
    // range its siblings hold unless one was picked, so the product
    // cannot end up split across two ranges.
    const picked = f.get('range');
    const sibling = stock.find((r) => r.name.toLowerCase() === name.toLowerCase() && rangeById.get(r.id));
    const product_range: ProductRange = isProductRange(picked)
      ? picked
      : (sibling && rangeById.get(sibling.id)) || guessRange(name);

    const { error } = await supabase.from('stock_items').insert({
      name,
      product_range,
      category: String(f.get('category')),
      size: String(f.get('size')),
      price: Number(f.get('price')) || 0,
      quantity: Number(f.get('quantity')) || 0,
      low_stock_alert: Number(f.get('alert')) || 3,
    });
    if (error) return flash(error.message);
    setModal(null);
    flash('Item added.');
    load();
  }

  async function saveItem(form: HTMLFormElement) {
    if (!editing) return;
    const f = new FormData(form);
    // Read a field's new value only if the viewer is actually allowed to
    // change it — a disabled input is excluded from FormData anyway, but
    // this also stops a re-enabled field (e.g. via devtools) from being
    // sent as a change; the RLS trigger enforces this again server-side.
    const newQty = permissions.can_adjust_stock ? Number(f.get('quantity')) || 0 : editing.on_hand;
    const newPrice = permissions.can_change_prices ? Number(f.get('price')) || 0 : editing.price;
    const newAlert = permissions.can_change_targets ? Number(f.get('alert')) || 0 : editing.low_stock_alert;
    const diff = newQty - editing.on_hand;

    const { error } = await supabase
      .from('stock_items')
      .update({
        quantity: newQty,
        price: newPrice,
        low_stock_alert: newAlert,
        updated_at: new Date().toISOString(),
      })
      .eq('id', editing.id);

    if (error) return flash(error.message);

    // Admin only (the field is not rendered otherwise, and
    // check_stock_item_update() refuses it from a helper). Written across
    // every size of the product, since range belongs to the product.
    const newRange = f.get('range');
    if (isAdmin && isProductRange(newRange) && newRange !== rangeById.get(editing.id)) {
      const { error: rangeError } = await supabase
        .from('stock_items')
        .update({ product_range: newRange })
        .eq('name', editing.name);
      if (rangeError) return flash(rangeError.message);
    }

    if (diff !== 0) {
      await supabase.from('stock_movements').insert({
        stock_item_id: editing.id,
        change: diff,
        reason: 'Counted by hand',
        created_by: userEmail,
      });
    }
    setModal(null);
    setEditing(null);
    flash('Stock updated.');
    load();
  }

  async function addOrder(form: HTMLFormElement) {
    const f = new FormData(form);
    const name = String(f.get('customer') ?? '').trim();
    if (!name) return flash('Customer name is required.');

    const itemId = String(f.get('item'));
    const item = stock.find((i) => i.id === itemId);

    const { error } = await supabase.from('orders').insert({
      customer_name: name,
      customer_email: String(f.get('email') ?? '').trim() || null,
      stock_item_id: itemId || null,
      quantity: Number(f.get('quantity')) || 1,
      unit_price: item?.price ?? 0,
      payment_status: String(f.get('status')),
      ordered_at: String(f.get('date') || new Date().toISOString().slice(0, 10)),
      source: 'manual',
    });
    if (error) return flash(error.message);
    setModal(null);
    flash('Order recorded.');
    load();
  }

  // Sets Wix inventory from the tracker's `available`, taking
  // spoken-for sizes off sale. Reports first, then asks: this changes
  // the public shop, so it should not happen on a single stray tap.
  //
  // The POST imports the day's Wix orders before it pushes anything,
  // the same order as the evening cron — otherwise a midday push
  // would hand back stock already sold online. That means the preview
  // below is taken BEFORE the import and can read a little high, which
  // the confirm text says outright rather than quietly.
  //
  // EVERY outcome ends in a visible message, including cancelling and
  // including a push that changed nothing. The first version returned
  // silently when the confirm was dismissed, which made 'I cancelled'
  // and 'it did nothing' look identical, and left no way to tell which
  // had happened.
  async function pushToWix() {
    setPushing(true);
    setPushSummary(null);
    try {
      const preview = await fetch('/api/wix-push').then((r) => r.json());
      if (!preview.ok) {
        setPushSummary(preview.reason ?? preview.error ?? 'Could not reach Wix.');
        return;
      }
      const c = preview.counts;
      const summary =
        `Set ${c.linesConsidered} sizes in Wix?\n\n` +
        `${c.wouldStayOnSale} stay on sale\n` +
        `${c.wouldBlock} go to zero (blocked online)\n` +
        `${c.wouldChange} would actually change\n` +
        (c.skipped ? `${c.skipped} skipped — no Wix link\n` : '') +
        '\nToday\u2019s Wix orders are imported first, so the final ' +
        'numbers may come out lower than this.' +
        (preview.pushEnabled
          ? ''
          : '\n\nWIX_PUSH_ENABLED is off, so the orders will be imported '
            + 'but nothing will be sent to Wix.');
      if (!window.confirm(summary)) {
        setPushSummary('Sync cancelled — nothing was imported or sent.');
        return;
      }

      const result = await fetch('/api/wix-push', { method: 'POST' }).then((r) => r.json());
      const rc = result.counts;
      // What the import brought in is reported whether or not it was
      // anything: 'no new orders' and 'the import never ran' must not
      // look the same, same reasoning as the cancel message above.
      const imported = result.sync?.imported ?? 0;
      // A payment matched to a /sell order is merged into it, not imported.
      const merged = result.sync?.paymentLinkMerges?.length ?? 0;
      const mergedNote = merged
        ? `Matched ${merged} Wix payment${merged === 1 ? '' : 's'} to existing payment-link order${merged === 1 ? '' : 's'}. `
        : '';
      const fees = result.sync?.nonStockImported ?? 0;
      const feeNote = fees ? `(${fees} of them fee${fees === 1 ? '' : 's'}, recorded as Done) ` : '';
      const importedNote = imported
        ? `Imported ${imported} new Wix order line${imported === 1 ? '' : 's'} first. ${feeNote}${mergedNote}`
        : merged
          ? mergedNote
          : 'No new Wix orders to import. ';
      setPushSummary(
        result.error
          ? `Push failed: ${result.error}`
          : !result.wrote
            ? importedNote + result.reason
            : importedNote +
              `${result.reason} ${rc.wouldBlock} blocked, ${rc.newlyTracked} newly tracked` +
              (rc.failed ? `, ${rc.failed} FAILED.` : '.')
      );
    } catch {
      setPushSummary('Could not reach Wix.');
    } finally {
      // Whatever the outcome, the import may have added orders.
      load();
      setPushing(false);
    }
  }

  // Juniors / Seniors. A plain column update any committee member may
  // make; it changes nothing about stock, payment or handover.
  async function setOrderGroup(ids: string[], group: OrderGroupName) {
    const { error } = await supabase.from('orders').update({ order_group: group }).in('id', ids);
    if (error) return flash(error.message);
    const label = group === 'juniors' ? 'Juniors' : 'Seniors';
    flash(ids.length === 1 ? `Set to ${label}.` : `${ids.length} orders set to ${label}.`);
    load();
  }

  // "Set all for this customer": that customer's open orders, matched
  // the same way the Ready view groups customers (name + email).
  function customerOpenIds(o: OrderRow): string[] {
    const key = customerKey(o);
    return classifiedOrders
      .filter((c) => c.state !== 'done' && customerKey(c.order) === key)
      .map((c) => c.order.id);
  }

  function groupActions(o: OrderRow) {
    const actions: { label: string; onClick: () => void }[] = [];
    if (o.order_group !== 'juniors') actions.push({ label: 'Set to Juniors', onClick: () => setOrderGroup([o.id], 'juniors') });
    if (o.order_group !== 'seniors') actions.push({ label: 'Set to Seniors', onClick: () => setOrderGroup([o.id], 'seniors') });
    const ids = customerOpenIds(o);
    if (ids.length > 1) {
      actions.push(
        { label: `Set all for this customer: Juniors (${ids.length})`, onClick: () => setOrderGroup(ids, 'juniors') },
        { label: `Set all for this customer: Seniors (${ids.length})`, onClick: () => setOrderGroup(ids, 'seniors') },
      );
    }
    return actions;
  }

  async function markPaid(id: string) {
    await supabase.from('orders').update({ payment_status: 'paid' }).eq('id', id);
    flash('Marked as paid.');
    load();
  }

  // Opens the handover modal rather than writing straight away — for a
  // fresh handover (no `existing`) it defaults to today and whatever
  // initials were last used this session; for "Edit handover" on an
  // already-done order it pre-fills from that order's own values so a
  // mistake can be corrected without an undo/redo round trip.
  // noStock: "Mark handed over (no stock change)" - admin only, for an
  // order whose garment left before the stock count it came out of was
  // taken. Goes through mark_handed_over_no_stock(), which checks admin,
  // requires the note and logs a change-0 stock movement.
  function openHandoverModal(ids: string[], existing?: OrderRow, noStock = false) {
    const today = new Date().toISOString().slice(0, 10);
    let remembered = '';
    try { remembered = sessionStorage.getItem('handoverInitials') ?? ''; } catch {}

    setHandoverForm({
      ids,
      date: existing?.distributed_at ? existing.distributed_at.slice(0, 10) : today,
      initials: existing?.handed_over_by ?? remembered,
      note: existing?.handover_note ?? '',
      noStock,
    });
    setModal('handover');
  }

  // Money still owed on the unpaid orders among `ids`; 0 when all are paid.
  const owedOn = (ids: string[]) =>
    orders
      .filter((o) => ids.includes(o.id) && o.payment_status !== 'paid')
      .reduce((sum, o) => sum + o.quantity * Number(o.unit_price), 0);

  async function saveHandover(form: HTMLFormElement) {
    if (!handoverForm) return;
    const f = new FormData(form);
    const date = String(f.get('date') ?? '').trim();
    const initials = String(f.get('initials') ?? '').trim();
    const note = String(f.get('note') ?? '').trim() || null;
    if (!date) return flash('Date is required.');
    if (!initials) return flash('Initials are required.');
    if (handoverForm.noStock && !note) return flash('A note is required.');

    try { sessionStorage.setItem('handoverInitials', initials); } catch {}

    if (handoverForm.noStock) {
      for (const id of handoverForm.ids) {
        const { error } = await supabase.rpc('mark_handed_over_no_stock', {
          p_order_id: id,
          p_note: note,
          p_handed_over_by: initials,
          p_handed_over_at: new Date(`${date}T12:00:00`).toISOString(),
        });
        if (error) return flash(error.message);
      }
      setModal(null);
      setHandoverForm(null);
      flash('Marked handed over. Stock unchanged.');
      load();
      return;
    }

    const { error } = await supabase
      .from('orders')
      .update({
        // Noon rather than midnight so the chosen calendar date can't
        // shift a day either way once toLocaleDateString re-renders it
        // in the viewer's own timezone.
        distributed_at: new Date(`${date}T12:00:00`).toISOString(),
        handed_over_by: initials,
        handover_note: note,
      })
      .in('id', handoverForm.ids);
    if (error) return flash(error.message);
    setModal(null);
    setHandoverForm(null);
    flash(handoverForm.ids.length > 1 ? `Handed over ${handoverForm.ids.length} items.` : 'Handed over.');
    load();
  }

  async function undoHandover(id: string) {
    const { error } = await supabase
      .from('orders')
      // given_stock_item_id is cleared here too: the reversal trigger
      // reads it from OLD before this clears it, so stock still goes
      // back to whichever size it actually came off, and a re-done
      // handover starts clean rather than carrying a stale substitute.
      .update({ distributed_at: null, handed_over_by: null, handover_note: null, given_stock_item_id: null })
      .eq('id', id);
    if (error) return flash(error.message);
    flash('Handover reversed.');
    load();
  }

  // Admin-only correction flow for when the customer was given a
  // different size than they ordered. Offers every other live,
  // non-retired size of the same product; the database (not just this
  // filter) refuses a different product or a given size without enough
  // stock to cover the order.
  function openSubstituteModal(order: OrderRow) {
    const ordered = order.stock_item_id ? byId.get(order.stock_item_id) : null;
    if (!ordered) return flash('Cannot find the ordered item.');
    const options = liveStock.filter((s) => s.name === ordered.name && s.id !== ordered.id);
    if (options.length === 0) return flash('No other sizes of this product to give instead.');

    const today = new Date().toISOString().slice(0, 10);
    let remembered = '';
    try { remembered = sessionStorage.getItem('handoverInitials') ?? ''; } catch {}

    setSubstituteForm({ id: order.id, date: today, initials: remembered, note: '', options, givenId: options[0].id });
    setModal('substitute');
  }

  async function saveSubstitute(form: HTMLFormElement) {
    if (!substituteForm) return;
    const f = new FormData(form);
    const date = String(f.get('date') ?? '').trim();
    const initials = String(f.get('initials') ?? '').trim();
    const note = String(f.get('note') ?? '').trim() || null;
    const givenId = String(f.get('given') ?? '');
    if (!date) return flash('Date is required.');
    if (!initials) return flash('Initials are required.');
    if (!givenId) return flash('Pick the size actually given.');

    try { sessionStorage.setItem('handoverInitials', initials); } catch {}

    const { error } = await supabase
      .from('orders')
      .update({
        distributed_at: new Date(`${date}T12:00:00`).toISOString(),
        handed_over_by: initials,
        handover_note: note,
        given_stock_item_id: givenId,
      })
      .eq('id', substituteForm.id);
    if (error) return flash(error.message);
    setModal(null);
    setSubstituteForm(null);
    flash('Handed over a different size.');
    load();
  }

  // The unpaid /sell rows of this order's sale (orders.sale_id), so one
  // message or email covers everything still owed from one checkout.
  // Paid rows are left out: they need no link. No sale_id is a sale of one.
  function unpaidSaleRows(o: OrderRow): OrderRow[] {
    if (!o.sale_id) return [o];
    const rows = orders.filter(
      (x) => x.sale_id === o.sale_id && x.source === 'manual' && x.payment_status === 'pending',
    );
    return rows.length > 0 ? rows : [o];
  }

  // Admin-only. The server re-reads the order and its sale and rebuilds
  // the same email /sell sends (including the "taken now" wording from
  // distributed_at); the address is shown here so it can be checked
  // before anything goes.
  async function resendLink(o: OrderRow) {
    const n = unpaidSaleRows(o).length;
    const what = n > 1 ? `the payment links for ${n} unpaid items` : 'the payment link';
    if (!window.confirm(`Email ${what} for ${o.customer_name} to ${o.customer_email}?`)) return;
    try {
      const res = await fetch('/api/send-payment-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: o.id, resend: true }),
      });
      const result = await res.json();
      flash(result.sent ? `Payment link emailed to ${o.customer_email}.` : `Not sent: ${result.reason ?? result.error ?? 'Sending failed.'}`);
    } catch {
      flash('Not sent: no connection.');
    }
    load();
  }

  // Payment link by SMS / WhatsApp instead of email. The clipboard write
  // runs first, synchronously from the tap, since iOS refuses either
  // without a fresh user gesture; recording on the order comes after.
  function hasShopPage(o: OrderRow): boolean {
    return unpaidSaleRows(o).some((x) => x.stock_items?.wix_product_url);
  }

  function paymentMessage(rows: OrderRow[]): string | null {
    if (!rows.some((x) => x.stock_items?.wix_product_url)) return null;
    return buildPaymentMessage({
      customerName: rows[0].customer_name,
      email: rows[0].customer_email,
      items: rows.map((x) => ({
        productName: x.stock_items?.name ?? 'Item',
        size: x.stock_items?.size ?? '',
        quantity: x.quantity,
        unitPrice: Number(x.unit_price) || 0,
        paymentUrl: x.stock_items?.wix_product_url
          ? sizedProductUrl(x.stock_items.wix_product_url, x.stock_items.wix_variant_id)
          : null,
        collected: !!x.distributed_at,
      })),
    });
  }

  async function recordLinkShared(ids: string[], via: 'copied') {
    await supabase
      .from('orders')
      .update({ link_shared_at: new Date().toISOString(), link_shared_via: via })
      .in('id', ids);
    load();
  }

  async function copyMessage(o: OrderRow) {
    const rows = unpaidSaleRows(o);
    const text = paymentMessage(rows);
    if (!text) return;
    if (!(await copyText(text))) return flash('Could not copy the message.');
    flash(rows.length > 1 ? `Copied (${rows.length} items)` : 'Copied');
    recordLinkShared(rows.map((x) => x.id), 'copied');
  }

  async function removeOrder(id: string) {
    if (!confirm('Remove this order?')) return;
    const { error } = await supabase.from('orders').delete().eq('id', id);
    if (error) return flash(error.message);
    flash('Order removed.');
    load();
  }

  // ---- Derived -------------------------------------------------------
  // How many rows each /sell checkout wrote, for the "Sale of 3" tag.
  const saleSizes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const o of orders) if (o.sale_id) counts.set(o.sale_id, (counts.get(o.sale_id) ?? 0) + 1);
    return counts;
  }, [orders]);
  const saleSizeOf = (o: OrderRow) => (o.sale_id ? saleSizes.get(o.sale_id) ?? 1 : 1);

  // Memoised because classifyOrders() takes it as a dependency; a fresh
  // Map every render would defeat that memo.
  const byId = useMemo(() => new Map(stock.map((s) => [s.id, s])), [stock]);

  // Everything a person browses or picks from reads liveStock; only
  // order history reads `stock`. A retired line is a line the club has
  // stopped selling, so offering it for a new order is offering
  // something that cannot be supplied - but its past orders still have
  // to resolve to a product name, which is why byId above keeps them.
  const liveStock = useMemo(
    () => stock.filter((s) => !retired.has(s.id)),
    [stock, retired]
  );

  // Restock is projected from last season's sales, NOT target_level.
  // The projection itself lives in lib/restock.ts so the home page's
  // "lines to reorder" tile can give the same answer; it used to read
  // stock_overview.suggested_order and disagree.
  const restock = useMemo(
    () => projectRestock({ stock, orders, listedAt, retired }),
    [stock, orders, listedAt, retired]
  );
  const season = restock.season;

  const restockOrder = restock.order;
  const noHistoryGroups = restock.noHistory;
  const noHistoryCount = restock.noHistoryCount;
  const restockUnits = restock.units;
  const restockValue = restock.value;

  // Counted over liveStock so the summary and the grid below it can
  // never disagree: a figure the grid has no row to explain reads as a
  // bug in the grid. Retirement zeroes a line's stock (see migration
  // 20260922000001), so today this changes none of the three.
  const totalOnHand = liveStock.reduce((n, s) => n + s.on_hand, 0);
  const totalCommitted = liveStock.reduce((n, s) => n + s.committed, 0);
  const totalShort = liveStock.reduce((n, s) => n + s.shortfall, 0);
  const toOrder = restockUnits;
  const owed = orders
    .filter((o) => o.payment_status === 'pending' && !isFeeOrder(o))
    .reduce((n, o) => n + o.unit_price * o.quantity, 0);

  // Search and category match the product; the status filter keeps any
  // product with at least one size in that state (the non-matching
  // cells are dimmed rather than dropped, so the row still adds up).
  const visibleGroups = groupStock(liveStock)
    .filter((g) => {
      const q = search.trim().toLowerCase();
      if (q && !g.name.toLowerCase().includes(q)) return false;
      if (cat && !g.rows.some((s) => s.category === cat)) return false;
      if (level && !g.rows.some((s) => s.stock_status === level)) return false;
      return true;
    })
    .sort((a, b) => STATUS_RANK[a.worst] - STATUS_RANK[b.worst] || a.name.localeCompare(b.name));

  // Only the size columns some visible product actually uses, so a
  // search for caps doesn't drag along thirteen empty columns.
  const visibleColumns = MATRIX_COLUMNS.filter((c) => visibleGroups.some((g) => g.cells.has(c)));

  const isDimmed = (s: StockRow) => Boolean(level) && s.stock_status !== level;

  const orderStates = useMemo(() => classifyOrders(orders, byId), [orders, byId]);
  const classifiedOrders = orders.map((o) => ({
    order: o,
    state: orderStates.get(o.id) ?? 'unpaid',
  }));

  // The group switch filters AFTER classification, never before: Ready
  // vs Waiting is a queue across every order for a size, so classifying
  // only the Juniors would let a Juniors order claim a shirt an earlier
  // Seniors order is already owed.
  //
  // Counts include Done orders, so Juniors + Seniors + Unassigned adds
  // up to All and it is clear where every completed order lives. The
  // amber "needs sorting" cue on Unassigned is driven by OPEN orders
  // only: Done orders of non-JNR sizes stay unassigned by design.
  const groupCount = (f: GroupFilter) => classifiedOrders.filter((c) => inGroup(c.order, f)).length;
  const groupCounts: Record<GroupFilter, number> = {
    juniors: groupCount('juniors'),
    seniors: groupCount('seniors'),
    unassigned: groupCount('unassigned'),
    all: groupCount('all'),
    fees: groupCount('fees'),
  };
  const openUnassigned = classifiedOrders.filter((c) => c.state !== 'done' && c.state !== 'fee' && c.order.order_group == null).length;
  const showingFees = groupFilter === 'fees';
  // The Ready layout is for handing gear over; Fees is always a flat list.
  const readyView = orderChip === 'ready' && !showingFees;
  const groupedOrders = classifiedOrders.filter((c) => inGroup(c.order, groupFilter));

  const orderCounts = {
    all: groupedOrders.length,
    unpaid: groupedOrders.filter((c) => c.state === 'unpaid').length,
    owing: groupedOrders.filter((c) => c.state === 'owing').length,
    ready: groupedOrders.filter((c) => c.state === 'ready').length,
    waiting: groupedOrders.filter((c) => c.state === 'waiting').length,
    done: groupedOrders.filter((c) => c.state === 'done').length,
  };

  const searchedOrders = groupedOrders.filter(({ order: o }) => {
    const q = orderSearch.trim().toLowerCase();
    if (!q) return true;
    // "10179" or "#10179" finds a Wix order by its number.
    const num = q.replace(/^#/, '');
    return (
      o.customer_name.toLowerCase().includes(q) ||
      (o.customer_email ?? '').toLowerCase().includes(q) ||
      (!!num && !!o.wix_order_number && o.wix_order_number.includes(num))
    );
  });

  const visibleOrders = orderChip === 'all' || showingFees ? searchedOrders : searchedOrders.filter((c) => c.state === orderChip);

  const readyGroups = groupByCustomer(searchedOrders.filter((c) => c.state === 'ready').map((c) => c.order));

  if (loading)
    return <p style={{ color: 'var(--ink-soft)' }}>Loading…</p>;

  // One matrix cell. A size the product doesn't come in gets a faint
  // dash (distinct from a tinted 0); otherwise each stock line in the
  // column is its own entry, labelled with its raw size only when the
  // cell holds more than one line or sits in Other.
  const matrixCell = (g: StockGroup, col: string) => {
    const lines = g.cells.get(col);
    if (!lines)
      return (
        <td key={col} className="matrix-num">
          <span className="matrix-none" title={`${g.name} doesn't come in ${col}`}>–</span>
        </td>
      );

    const labelled = lines.length > 1 || col === OTHER_COLUMN;
    return (
      <td key={col} className="matrix-num matrix-cell">
        <div className="matrix-stack">
          {lines.map((s) => {
            const cls = `matrix-line matrix-${s.stock_status}${isDimmed(s) ? ' is-dimmed' : ''}`;
            const detail = `${s.name} · ${s.size}: ${s.on_hand} on hand, ${s.committed} owed, ${s.available} available`;
            const content = (
              <>
                {labelled && <span className="matrix-line-size">{s.size}</span>}
                <span className="matrix-line-count">{s.on_hand}</span>
              </>
            );
            return canEditStock ? (
              <button
                key={s.id}
                type="button"
                className={cls}
                title={detail}
                aria-label={`Edit ${detail}`}
                onClick={() => { setEditing(s); setModal('edit'); }}
              >
                {content}
              </button>
            ) : (
              <span key={s.id} className={cls} title={detail}>{content}</span>
            );
          })}
        </div>
      </td>
    );
  };

  return (
    <>
      {message && <div className="note note-ok" style={{ marginBottom: '1rem' }}>{message}</div>}

      <div className="metrics">
        <div className="metric">
          <span>On hand</span><strong>{totalOnHand}</strong>
          <small>garments in the cupboard</small>
        </div>
        <div className="metric">
          <span>Owed to people</span><strong>{totalCommitted}</strong>
          <small>paid, not handed over</small>
        </div>
        <div className="metric">
          <span>Short</span>
          {/* Same purple as Short in the grid, so the summary and the
              cells agree. Only when non-zero: a zero is not a warning. */}
          <strong style={{ color: totalShort ? 'var(--stock-oversold)' : undefined }}>{totalShort}</strong>
          <small>owed with nothing to give</small>
        </div>
        <div className="metric">
          <span>To order</span><strong>{toOrder}</strong>
          <small>{money(owed)} still unpaid</small>
        </div>
      </div>

      {/* ---------------- Stock ---------------- */}
      {section === 'stock' && (
        <div className="card">
          <div className="card-head">
            <h2>Inventory</h2>
            {isAdmin && (
              <div className="head-actions">
                <button className="btn-mini" disabled={pushing} onClick={pushToWix}>
                  {pushing ? 'Syncing…' : 'Sync with Wix'}
                </button>
                <button className="btn-solid" onClick={() => setModal('item')}>Add item</button>
              </div>
            )}
          </div>

          {pushSummary && (
            <div className="push-summary" role="status">
              <span>{pushSummary}</span>
              <button aria-label="Dismiss" onClick={() => setPushSummary(null)}>×</button>
            </div>
          )}
          <div className="filters">
            <input placeholder="Search items" value={search} onChange={(e) => setSearch(e.target.value)} />
            <select value={cat} onChange={(e) => setCat(e.target.value)}>
              <option value="">All categories</option>
              {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
            </select>
            <select value={level} onChange={(e) => setLevel(e.target.value)}>
              <option value="">All levels</option>
              <option value="ok">In stock</option>
              <option value="low">Low</option>
              <option value="out">None left</option>
              <option value="oversold">Short</option>
            </select>
            {/* Sits with the filters rather than the header buttons: the
                key belongs next to the controls that change what the
                grid shows, and it is read while scanning, not before.
                aria-hidden because it restates colour the table already
                conveys in text. */}
            <div className="matrix-legend" aria-hidden="true">
              <span className="matrix-key matrix-ok">In stock</span>
              <span className="matrix-key matrix-low">Low</span>
              <span className="matrix-key matrix-out">None left</span>
              <span className="matrix-key matrix-oversold">Short</span>
              <span className="matrix-key matrix-notoffered">Not offered</span>
            </div>
          </div>
          {visibleGroups.length === 0 ? (
            <div className="empty">Nothing matches those filters.</div>
          ) : (
            <>
              <div className="matrix-wrap">
                <table className="matrix">
                  <thead>
                    <tr>
                      <th className="matrix-product" scope="col">Product</th>
                      {visibleColumns.map((c) => (
                        <th key={c} className="matrix-num" scope="col">{c}</th>
                      ))}
                      <th className="matrix-num matrix-total" scope="col">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleGroups.map((g) => (
                      <tr key={g.key}>
                        <th className="matrix-product" scope="row">
                          <span className="matrix-name">{g.name}</span>
                          <span className="matrix-meta">
                            {g.category}
                            {g.owed > 0 && (
                              <span
                                className="matrix-owed"
                                title={g.rows
                                  .filter((s) => s.committed > 0)
                                  .map((s) => `${s.size}: ${s.committed}`)
                                  .join(', ')}
                              >
                                {' · '}{g.owed} owed
                              </span>
                            )}
                          </span>
                        </th>
                        {visibleColumns.map((c) => matrixCell(g, c))}
                        <td className={`matrix-num matrix-total${level ? ' is-dimmed' : ''}`}>{g.onHand}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* ---------------- Restock ---------------- */}
      {section === 'restock' && (
        <div className="card">
          <div className="card-head">
            <h2>What to order</h2>
            <button onClick={() => {
              const lines = restockOrder
                .flatMap((g) => g.lines.map((l) => `${l.suggested} x ${g.name} — ${l.size}`))
                .join('\n');
              navigator.clipboard.writeText(lines);
              flash('Order list copied.');
            }}>Copy list</button>
          </div>

          <p className="restock-basis">
            Projected from sales in <strong>{season.label}</strong>, the same
            window last season. Suggested order is last season&rsquo;s demand
            less what&rsquo;s available now.
          </p>

          {restockOrder.length === 0 ? (
            <div className="empty">
              Nothing to order. Every size covers last season&rsquo;s demand.
            </div>
          ) : (
            <>
              <table>
                {/* Headings repeat under every product rather than once
                    at the top: the list is long enough that a single
                    header scrolls away, and "Sold last season" vs
                    "Available" vs "Order" are three similar-looking
                    numbers to be guessing at from memory. */}
                {restockOrder.map((g) => (
                  <tbody key={g.name}>
                    <tr className="restock-product">
                      <th colSpan={5} scope="colgroup">{g.name}</th>
                    </tr>
                    <tr className="restock-colheads">
                      <th scope="col">Size</th>
                      <th scope="col" className="num">Sold last season</th>
                      <th scope="col" className="num">Available</th>
                      <th scope="col" className="num">Owed</th>
                      <th scope="col" className="num">Order</th>
                    </tr>
                    {g.lines.map((l) => (
                      <tr key={l.id}>
                        <td>{l.size}</td>
                        <td className="num">
                          {l.demand === null
                            ? <span className="restock-nohistory">No history</span>
                            : l.demand}
                        </td>
                        <td className="num">{l.available}</td>
                        <td className="num">
                          {l.shortfall > 0 ? <span className="pill pill-short">{l.shortfall}</span> : '—'}
                        </td>
                        <td className="num restock-qty">{l.suggested}</td>
                      </tr>
                    ))}
                    <tr className="restock-subtotal">
                      <td colSpan={4}>{g.name} subtotal</td>
                      <td className="num">{g.units} &middot; {money(g.value)}</td>
                    </tr>
                  </tbody>
                ))}
                <tfoot>
                  <tr>
                    <td colSpan={4}>Total to order</td>
                    <td className="num">{restockUnits} units &middot; {money(restockValue)}</td>
                  </tr>
                </tfoot>
              </table>
              <p className="restock-note">
                Owed is shown for context and is not added on top: it is
                already reflected in a negative Available. A line marked
                &ldquo;No history&rdquo; here went on sale after the window, so
                there is nothing to project from &mdash; it is listed because
                orders are owed on it, not because of past demand.
              </p>
            </>
          )}

          {noHistoryCount > 0 && (
            <div className="restock-newblock">
              <button
                className="restock-newblock-head"
                aria-expanded={showNoHistory}
                onClick={() => setShowNoHistory((v) => !v)}
              >
                <span aria-hidden="true">{showNoHistory ? '▾' : '▸'}</span>
                New to the shop &mdash; no sales history yet ({noHistoryCount})
              </button>
              {showNoHistory && (
                <>
                  <p className="restock-note">
                    These went on sale after {season.label}, so last
                    season&rsquo;s figures say nothing about them. They are not
                    a zero &mdash; there is simply nothing to project from.
                    Judge these by eye.
                  </p>
                  <table>
                    {noHistoryGroups.map((g) => (
                      <tbody key={g.name}>
                        <tr className="restock-product">
                          <th colSpan={3} scope="colgroup">{g.name}</th>
                        </tr>
                        <tr className="restock-colheads">
                          <th scope="col">Size</th>
                          <th scope="col" className="num">On hand</th>
                          <th scope="col" className="num">Available</th>
                        </tr>
                        {g.lines.map((l) => (
                          <tr key={l.id}>
                            <td>{l.size}</td>
                            <td className="num">{l.available + l.shortfall}</td>
                            <td className="num">{l.available}</td>
                          </tr>
                        ))}
                      </tbody>
                    ))}
                  </table>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* ---------------- Orders ---------------- */}
      {section === 'orders' && (
        <div className="card orders-card">
          <div className="card-head">
            <h2>Orders</h2>
            <button className="btn-solid" onClick={() => setModal('order')}>Add order</button>
          </div>

          {/* Juniors / Seniors / Unassigned / All. Counts include Done
              orders; Unassigned turns amber while any OPEN order is
              unassigned, so what still needs sorting stands out. */}
          <div className="group-switch" role="group" aria-label="Show orders for">
            {GROUP_FILTERS.map((g) => (
              <button
                key={g.key}
                type="button"
                className="group-switch-btn"
                data-active={groupFilter === g.key}
                data-attention={g.key === 'unassigned' && openUnassigned > 0}
                aria-pressed={groupFilter === g.key}
                onClick={() => setGroupFilter(g.key)}
              >
                <span>{g.label}</span>
                <span className="group-switch-count">{groupCounts[g.key]}</span>
              </button>
            ))}
          </div>

          {!showingFees && <div className="chip-row">
            {CHIPS.map((c) => (
              <button
                key={c.key}
                type="button"
                className="chip"
                data-active={orderChip === c.key}
                onClick={() => setOrderChip(c.key)}
              >
                <span className="chip-count">{orderCounts[c.key]}</span>
                <span>{c.label}</span>
              </button>
            ))}
          </div>}

          <div className="filters">
            <input placeholder="Search by name, email or Wix #" value={orderSearch} onChange={(e) => setOrderSearch(e.target.value)} />
          </div>

          {/* Both views share one column grid — Name | Qty | Item | Ordered
              | (status) | action | ⋯ — so switching chips doesn't shift
              anything. In Ready, each customer is its own <tbody>: the
              name and "Hand over all" cells span that customer's item
              rows, pinned to the top, and each item keeps its own ⋯. */}
          <table className="orders-table">
            <thead>
              <tr>
                <th className="orders-who">Name</th>
                <th className="orders-qty">Qty</th>
                <th>Item</th>
                <th className="orders-date">Ordered</th>
                {!readyView && <th>Status</th>}
                <th className="orders-action"><span className="sr-only">Action</span></th>
                <th className="orders-menu"><span className="sr-only">More</span></th>
              </tr>
            </thead>
            {readyView ? (
              readyGroups.length === 0 ? (
                <tbody>
                  <tr><td colSpan={6}><div className="empty">Nothing ready to hand over.</div></td></tr>
                </tbody>
              ) : readyGroups.map((g) => (
                <tbody className="order-group" key={g.key}>
                  {g.items.map((i, n) => (
                    <tr key={i.id}>
                      {n === 0 && (
                        <td className="orders-who order-group-who" rowSpan={g.items.length}>
                          <strong>{g.name}</strong>
                          <div>{g.email ?? '—'}</div>
                        </td>
                      )}
                      <td className="orders-qty">{i.quantity}</td>
                      <td className="orders-item">{orderItemLabel(i)}</td>
                      {/* Blank when it repeats the row above — a group's
                          items usually share one order date. A different
                          date (the customer ordered twice) still shows. */}
                      <td className="orders-date">
                        {n > 0 && formatDate(g.items[n - 1].ordered_at) === formatDate(i.ordered_at)
                          ? null
                          : formatDate(i.ordered_at)}
                        <OrderTags o={i} saleSize={saleSizeOf(i)} />
                      </td>
                      {n === 0 && (
                        <td className="orders-action order-group-action" rowSpan={g.items.length}>
                          <button className="btn-mini" onClick={() => openHandoverModal(g.items.map((x) => x.id))}>
                            {g.items.length > 1 ? 'Hand over all' : 'Hand over'}
                          </button>
                        </td>
                      )}
                      <td className="orders-menu">
                        <RowMenu
                          actions={[
                            { label: 'Hand over', onClick: () => openHandoverModal([i.id]) },
                            ...groupActions(i),
                            ...(isAdmin ? [{ label: 'Hand over a different size', onClick: () => openSubstituteModal(i) }] : []),
                            ...(isAdmin ? [{ label: 'Mark handed over (no stock change)', onClick: () => openHandoverModal([i.id], undefined, true) }] : []),
                            ...(isAdmin ? [{ label: 'Remove', onClick: () => removeOrder(i.id) }] : []),
                          ]}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              ))
            ) : (
              <tbody>
                {visibleOrders.length === 0 ? (
                  <tr><td colSpan={7}><div className="empty">No orders match.</div></td></tr>
                ) : visibleOrders.map(({ order: o, state }) => (
                  <tr key={o.id}>
                    <td className="orders-who">
                      <strong>{o.customer_name}</strong>
                      <div>{o.customer_email ?? o.reference}</div>
                      {o.email_sent_at && !o.email_error && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)' }}>
                          Link emailed {new Date(o.email_sent_at).toLocaleDateString('en-AU', { day: 'numeric', month: 'numeric' })}
                        </div>
                      )}
                      {o.email_error && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--danger, #b3261e)' }}>
                          Link not sent: {o.email_error}
                        </div>
                      )}
                      {o.link_shared_at && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)' }}>
                          {linkSharedLabel(o.link_shared_via, o.link_shared_at)}
                        </div>
                      )}
                    </td>
                    <td className="orders-qty">{o.quantity}</td>
                    <td className="orders-item">{orderItemLabel(o)}</td>
                    <td className="orders-date">
                      {formatDate(o.ordered_at)}
                      <OrderTags o={o} saleSize={saleSizeOf(o)} />
                    </td>
                    <td>
                      {state === 'unpaid' && <span className="pill pill-out">Unpaid</span>}
                      {state === 'owing' && (
                        <>
                          <span className="pill pill-out">Has gear, unpaid</span>
                          {/* Same by/when line as Done: seeing when they
                              took it is the useful bit when chasing. */}
                          <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', marginTop: 4 }}>
                            {o.handed_over_by && <>by {o.handed_over_by} </>}
                            {o.distributed_at && <>· {formatDate(o.distributed_at)}</>}
                          </div>
                          {o.given_item && o.given_stock_item_id !== o.stock_item_id && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', marginTop: 2 }}>
                              Ordered {o.stock_items?.size} &rarr; Given {o.given_item.size}
                            </div>
                          )}
                        </>
                      )}
                      {state === 'fee' && (
                        <>
                          {o.payment_status === 'paid'
                            ? <span className="pill pill-ok">Paid</span>
                            : <span className="pill pill-out">Not paid</span>}
                          {o.wix_order_number && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', marginTop: 4 }}>
                              Wix #{o.wix_order_number}
                            </div>
                          )}
                        </>
                      )}
                      {state === 'ready' && <span className="pill pill-ok">Ready</span>}
                      {state === 'waiting' && <span className="pill pill-low">Waiting on stock</span>}
                      {state === 'done' && (
                        <>
                          <span className="pill pill-grey">Done</span>
                          <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', marginTop: 4 }}>
                            {o.handed_over_by && <>by {o.handed_over_by} </>}
                            {o.distributed_at && <>· {formatDate(o.distributed_at)}</>}
                          </div>
                          {o.given_item && o.given_stock_item_id !== o.stock_item_id && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', marginTop: 2 }}>
                              Ordered {o.stock_items?.size} &rarr; Given {o.given_item.size}
                            </div>
                          )}
                          {o.handover_note && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', fontStyle: 'italic', marginTop: 2 }}>
                              “{o.handover_note}”
                            </div>
                          )}
                          {o.handover_no_stock && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--ink-faint)', marginTop: 2 }}>
                              No stock change
                            </div>
                          )}
                        </>
                      )}
                    </td>
                    <td className="orders-action">
                      {(state === 'unpaid' || state === 'owing') && (
                        <button className="btn-mini" onClick={() => markPaid(o.id)}>Mark paid</button>
                      )}
                      {state === 'ready' && (
                        <button className="btn-mini" onClick={() => openHandoverModal([o.id])}>Hand over</button>
                      )}
                      {state === 'waiting' && (
                        <span style={{ fontSize: '0.78rem', color: 'var(--ink-faint)' }}>
                          {(o.stock_item_id ? byId.get(o.stock_item_id)?.on_hand : 0) ?? 0} in stock
                        </span>
                      )}
                      {(state === 'done' || state === 'owing') && permissions.can_undo_handover && (
                        <button className="btn-mini btn-quiet" onClick={() => undoHandover(o.id)}>Undo</button>
                      )}
                    </td>
                    <td className="orders-menu">
                      <RowMenu
                        actions={[
                          ...(state === 'done' ? [{ label: 'Edit handover', onClick: () => openHandoverModal([o.id], o) }] : []),
                          ...(state === 'unpaid' ? [{ label: 'Hand over', onClick: () => openHandoverModal([o.id]) }] : []),
                          ...groupActions(o),
                          ...(isAdmin && (state === 'ready' || state === 'waiting' || state === 'unpaid')
                            ? [{ label: 'Hand over a different size', onClick: () => openSubstituteModal(o) }]
                            : []),
                          ...(isAdmin && (state === 'ready' || state === 'waiting' || state === 'unpaid')
                            ? [{ label: 'Mark handed over (no stock change)', onClick: () => openHandoverModal([o.id], undefined, true) }]
                            : []),
                          ...(isAdmin && state !== 'fee' && o.source === 'manual' && o.payment_status === 'pending' && o.customer_email
                            ? [{ label: 'Resend payment link', onClick: () => resendLink(o) }]
                            : []),
                          ...((state === 'unpaid' || state === 'owing') && o.source === 'manual' && o.payment_status === 'pending' && hasShopPage(o)
                            ? [{ label: 'Copy payment message', icon: <CopyIcon />, onClick: () => copyMessage(o) }]
                            : []),
                          ...(isAdmin ? [{ label: 'Remove', onClick: () => removeOrder(o.id) }] : []),
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      )}

      {/* ---------------- Modals ---------------- */}
      {modal === 'item' && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <form className="modal" onSubmit={(e) => { e.preventDefault(); addItem(e.currentTarget); }}>
            <h3>Add stock item</h3>
            <div className="field"><label>Item name</label><input name="name" autoFocus /></div>
            <div className="field-pair">
              <div className="field"><label>Category</label>
                <select name="category">{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></div>
              <div className="field"><label>Size</label>
                <select name="size">{SIZES.map((s) => <option key={s}>{s}</option>)}</select></div>
            </div>
            <div className="field-pair">
              <div className="field"><label>Price (AUD)</label><input name="price" type="number" step="0.01" min="0" defaultValue="0" onWheel={(e) => e.currentTarget.blur()} /></div>
              <div className="field"><label>On hand now</label><input name="quantity" type="number" min="0" defaultValue="0" onWheel={(e) => e.currentTarget.blur()} /></div>
            </div>
            <div className="field"><label>Warn when available drops to</label><input name="alert" type="number" min="0" defaultValue="3" onWheel={(e) => e.currentTarget.blur()} /></div>
            <div className="field"><label>Range (for Sales)</label>
              <select name="range" defaultValue="">
                <option value="">Same as other sizes, or guess from name</option>
                {PRODUCT_RANGES.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
              </select></div>
            <div className="modal-actions">
              <button type="button" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn-solid">Add item</button>
            </div>
          </form>
        </div>
      )}

      {modal === 'edit' && editing && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <form className="modal" onSubmit={(e) => { e.preventDefault(); saveItem(e.currentTarget); }}>
            <h3>{editing.name} · {editing.size}</h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--ink-soft)', marginBottom: '1rem' }}>
              {editing.committed} owed to people. Available: {editing.available}.
            </p>
            <div className="field"><label>On hand (physical count)</label>
              <input name="quantity" type="number" min="0" defaultValue={editing.on_hand} autoFocus disabled={!permissions.can_adjust_stock} onWheel={(e) => e.currentTarget.blur()} /></div>
            <div className="field"><label>Price (AUD)</label>
              <input name="price" type="number" step="0.01" min="0" defaultValue={editing.price} disabled={!permissions.can_change_prices} onWheel={(e) => e.currentTarget.blur()} /></div>
            <div className="field"><label>Warn when available drops to</label>
              <input name="alert" type="number" min="0" defaultValue={editing.low_stock_alert} disabled={!permissions.can_change_targets} onWheel={(e) => e.currentTarget.blur()} /></div>
            {isAdmin && (
              <div className="field"><label>Range (all sizes of this product)</label>
                <select name="range" defaultValue={rangeById.get(editing.id) ?? ''}>
                  {!rangeById.get(editing.id) && <option value="">Not set</option>}
                  {PRODUCT_RANGES.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
                </select></div>
            )}
            <div className="modal-actions">
              <button type="button" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn-solid">Save</button>
            </div>
          </form>
        </div>
      )}

      {modal === 'handover' && handoverForm && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <form className="modal" onSubmit={(e) => { e.preventDefault(); saveHandover(e.currentTarget); }}>
            <h3>
              {handoverForm.noStock
                ? 'Mark handed over (no stock change)'
                : handoverForm.ids.length > 1 ? `Hand over ${handoverForm.ids.length} items` : 'Hand over'}
            </h3>
            {handoverForm.noStock && (
              <p style={{ fontSize: '0.82rem', color: 'var(--ink-soft)', marginBottom: '1rem' }}>
                For gear that left the cupboard before the stock count was taken. The order is
                marked handed over and stock is not reduced. Undoing it later puts nothing back.
                Logged with your note.
              </p>
            )}
            {owedOn(handoverForm.ids) > 0 && (
              <p className="sell-error" role="alert">
                Not paid yet: {money(owedOn(handoverForm.ids))} still owed
              </p>
            )}
            <div className="field"><label>Date handed over</label>
              <input name="date" type="date" defaultValue={handoverForm.date} autoFocus /></div>
            <div className="field"><label>Initials</label>
              <input name="initials" defaultValue={handoverForm.initials} placeholder="e.g. AB" required /></div>
            <div className="field"><label>{handoverForm.noStock ? 'Note (required)' : 'Comments (optional)'}</label>
              <textarea name="note" rows={3} defaultValue={handoverForm.note} required={handoverForm.noStock}
                placeholder={handoverForm.noStock ? 'e.g. Handed over before stock balanced' : undefined}></textarea></div>
            <div className="modal-actions">
              <button type="button" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn-solid">Confirm</button>
            </div>
          </form>
        </div>
      )}

      {modal === 'substitute' && substituteForm && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <form className="modal" onSubmit={(e) => { e.preventDefault(); saveSubstitute(e.currentTarget); }}>
            <h3>Hand over a different size</h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--ink-soft)', marginBottom: '1rem' }}>
              Stock comes off the size actually given, not the size ordered. The order keeps its
              original size on record.
            </p>
            {owedOn([substituteForm.id]) > 0 && (
              <p className="sell-error" role="alert">
                Not paid yet: {money(owedOn([substituteForm.id]))} still owed
              </p>
            )}
            <div className="field"><label>Size actually given</label>
              <select name="given" defaultValue={substituteForm.givenId} autoFocus>
                {substituteForm.options.map((s) => (
                  <option key={s.id} value={s.id}>{s.size} ({s.on_hand} on hand)</option>
                ))}
              </select>
            </div>
            <div className="field"><label>Date handed over</label>
              <input name="date" type="date" defaultValue={substituteForm.date} /></div>
            <div className="field"><label>Initials</label>
              <input name="initials" defaultValue={substituteForm.initials} placeholder="e.g. AB" required /></div>
            <div className="field"><label>Comments (optional)</label>
              <textarea name="note" rows={3} defaultValue={substituteForm.note}></textarea></div>
            <div className="modal-actions">
              <button type="button" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn-solid">Confirm</button>
            </div>
          </form>
        </div>
      )}

      {modal === 'order' && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <form className="modal" onSubmit={(e) => { e.preventDefault(); addOrder(e.currentTarget); }}>
            <h3>Record an order</h3>
            <div className="field"><label>Customer name</label><input name="customer" autoFocus /></div>
            <div className="field"><label>Email (optional)</label><input name="email" type="email" /></div>
            <div className="field"><label>Item</label>
              <select name="item">
                {liveStock.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name} · {i.size} ({i.available} available)
                  </option>
                ))}
              </select>
            </div>
            <div className="field-pair">
              <div className="field"><label>Quantity</label><input name="quantity" type="number" min="1" defaultValue="1" onWheel={(e) => e.currentTarget.blur()} /></div>
              <div className="field"><label>Payment</label>
                <select name="status"><option value="pending">Not paid yet</option><option value="paid">Paid</option></select></div>
            </div>
            <div className="field"><label>Date ordered</label>
              <input name="date" type="date" defaultValue={new Date().toISOString().slice(0, 10)} /></div>
            <div className="modal-actions">
              <button type="button" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn-solid">Record order</button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
