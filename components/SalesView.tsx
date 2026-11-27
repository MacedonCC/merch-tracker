'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { money as moneyCents, sizeRank } from '@/lib/types';
import { PRODUCT_RANGES, isProductRange, rangeLabel } from '@/lib/product-range';
import {
  PRESETS, bucketise, clubDay, formatDay, groupBy, matchesCommon, matchesProduct, presetRange,
  toCsv, toSaleLines, totalsOf, type Bucket, type Preset, type SaleLine, type SaleSourceRow, type SalesFilters,
} from '@/lib/sales';

// Every filter lives in the URL so a view can be shared. The URL is
// written with history.replaceState rather than the router: a router
// navigation would re-run the server page and re-read every order on
// each tap, when the rows are already here.

type Metric = 'units' | 'revenue';
type Period = 'week' | 'month';
type SortKey = 'name' | 'category' | 'range' | 'units' | 'revenue' | 'orders';

const GROUPS = [
  { key: 'all', label: 'All groups' },
  { key: 'juniors', label: 'Juniors' },
  { key: 'seniors', label: 'Seniors' },
  { key: 'unassigned', label: 'Unassigned' },
] as const;
const SIZES_FILTER = [
  { key: 'all', label: 'All sizes' },
  { key: 'junior', label: 'Junior (JNR)' },
  { key: 'adult', label: 'Adult' },
] as const;
const CHANNELS = [
  { key: 'all', label: 'All channels' },
  { key: 'online', label: 'Online (Wix)' },
  { key: 'ground', label: 'At the ground' },
] as const;
const SORTS: { key: SortKey; label: string; numeric: boolean }[] = [
  { key: 'name', label: 'Product', numeric: false },
  { key: 'category', label: 'Category', numeric: false },
  { key: 'range', label: 'Range', numeric: false },
  { key: 'units', label: 'Units', numeric: true },
  { key: 'revenue', label: 'Revenue', numeric: true },
  { key: 'orders', label: 'Orders', numeric: true },
];

// Prices are whole dollars almost everywhere, and on a phone the cents
// are what push a product name onto four lines.
const wholeDollars = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 });
function money(n: number): string {
  return Number.isInteger(Math.round(n * 100) / 100) ? wholeDollars.format(n) : moneyCents(n);
}

const isDay = (v: string | undefined): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
function pick<T extends string>(v: string | undefined, allowed: readonly { key: T }[], fallback: T): T {
  return allowed.some((a) => a.key === v) ? (v as T) : fallback;
}

export default function SalesView({ rows, initialParams }: { rows: SaleSourceRow[]; initialParams: Record<string, string> }) {
  const [params, setParams] = useState<Record<string, string>>(initialParams);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  function update(patch: Record<string, string | null>) {
    const next = { ...params };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') delete next[k];
      else next[k] = v;
    }
    setParams(next);
    const qs = new URLSearchParams(next).toString();
    window.history.replaceState(window.history.state, '', qs ? `/sales?${qs}` : '/sales');
  }

  const today = clubDay(new Date());
  const all = useMemo(() => toSaleLines(rows), [rows]);

  // ---- Parse the URL ----------------------------------------------------
  const preset: Preset = PRESETS.some((p) => p.key === params.preset)
    ? (params.preset as Preset)
    : isDay(params.from) || isDay(params.to) ? 'custom' : 'season';
  const range = preset === 'custom'
    ? { from: isDay(params.from) ? params.from : null, to: isDay(params.to) ? params.to : null }
    : presetRange(preset, today);

  const filters: SalesFilters = {
    from: range.from,
    to: range.to,
    group: pick(params.group, GROUPS, 'all'),
    range: isProductRange(params.range) ? params.range : 'all',
    sizes: pick(params.sizes, SIZES_FILTER, 'all'),
    category: params.category ?? '',
    product: params.product ?? '',
    size: params.size ?? '',
    channel: pick(params.channel, CHANNELS, 'all'),
    unpaid: params.unpaid === '1',
  };
  const showFees = params.fees === '1';
  const metric: Metric = params.metric === 'revenue' ? 'revenue' : 'units';
  const sortKey: SortKey = SORTS.some((s) => s.key === params.sort) ? (params.sort as SortKey) : 'revenue';
  const sortDir: 'asc' | 'desc' = params.dir === 'asc' ? 'asc' : params.dir === 'desc' ? 'desc'
    : SORTS.find((s) => s.key === sortKey)!.numeric ? 'desc' : 'asc';

  // ---- Filter -----------------------------------------------------------
  const goods = useMemo(() => all.filter((l) => !l.fee), [all]);
  const lines = goods.filter((l) => matchesCommon(l, filters) && matchesProduct(l, filters));
  const feeLines = showFees ? all.filter((l) => l.fee && matchesCommon(l, filters)) : [];
  const totals = totalsOf(lines);

  // Option lists come from every sale, not the date-filtered ones, so a
  // dropdown does not empty out as the dates move.
  const categories = Array.from(new Set(goods.map((l) => l.category))).sort();
  const productPool = goods.filter((l) =>
    (filters.range === 'all' || l.range === filters.range) &&
    (!filters.category || l.category === filters.category));
  const products = Array.from(new Set(productPool.map((l) => l.name))).sort();
  const sizePool = productPool.filter((l) =>
    (!filters.product || l.name === filters.product) &&
    (filters.sizes === 'all' || (filters.sizes === 'junior') === l.junior));
  const sizes = Array.from(new Set(sizePool.map((l) => l.size))).sort((a, b) => sizeRank(a) - sizeRank(b) || a.localeCompare(b));

  const activeCount = [
    preset !== 'season', filters.group !== 'all', filters.range !== 'all', filters.sizes !== 'all',
    !!filters.category, !!filters.product, !!filters.size, filters.channel !== 'all', filters.unpaid, showFees,
  ].filter(Boolean).length;

  // ---- Data gaps, stated on the page -----------------------------------
  const firstGround = goods.filter((l) => l.channel === 'ground').reduce<string | null>((m, l) => (!m || l.day < m ? l.day : m), null);
  const groundGap = firstGround && filters.channel !== 'online' && (!filters.from || filters.from < firstGround);
  const fallbackLines = [...lines, ...feeLines].filter((l) => l.priceFallback).length;
  const unpaidLines = filters.unpaid ? lines.filter((l) => !l.paid) : [];

  // ---- Chart ------------------------------------------------------------
  const chartFrom = filters.from ?? lines.reduce<string>((m, l) => (l.day < m ? l.day : m), today);
  const chartTo = filters.to && filters.to < today ? filters.to : today;
  const spanDays = (Date.parse(chartTo) - Date.parse(chartFrom)) / 86_400_000;
  const period: Period = params.by === 'week' || params.by === 'month' ? params.by : spanDays > 120 ? 'month' : 'week';
  const buckets = chartFrom <= chartTo ? bucketise(lines, period, chartFrom, chartTo) : [];

  // ---- Product table ----------------------------------------------------
  const productRows = groupBy(lines, (l) => l.name).map((g) => {
    const first = lines.find((l) => l.name === g.key)!;
    return { ...g, category: first.category, range: rangeLabel(first.range), retired: first.retired };
  });
  const dir = sortDir === 'asc' ? 1 : -1;
  productRows.sort((a, b) => {
    const av = sortKey === 'name' ? a.key : a[sortKey];
    const bv = sortKey === 'name' ? b.key : b[sortKey];
    const c = typeof av === 'number' ? av - (bv as number) : String(av).localeCompare(String(bv));
    return c * dir || a.key.localeCompare(b.key);
  });
  function sizesOf(name: string) {
    const rows = groupBy(lines.filter((l) => l.name === name), (l) => l.size);
    const numeric = sortKey === 'units' || sortKey === 'revenue' || sortKey === 'orders';
    return rows.sort((a, b) => numeric
      ? ((a[sortKey as 'units'] - b[sortKey as 'units']) * dir || sizeRank(a.key) - sizeRank(b.key))
      : sizeRank(a.key) - sizeRank(b.key));
  }
  function setSort(k: SortKey) {
    const numeric = SORTS.find((s) => s.key === k)!.numeric;
    const nextDir = k === sortKey ? (sortDir === 'asc' ? 'desc' : 'asc') : numeric ? 'desc' : 'asc';
    update({ sort: k === 'revenue' ? null : k, dir: nextDir === (numeric ? 'desc' : 'asc') ? null : nextDir });
  }

  // ---- Breakdowns -------------------------------------------------------
  const byCategory = groupBy(lines, (l) => l.category);
  const byRange = groupBy(lines, (l) => l.range ?? '', rangeLabel);
  const byChannel = groupBy(lines, (l) => l.channel, (k) => (k === 'online' ? 'Online (Wix)' : 'At the ground'));
  const feeRows = groupBy(feeLines, (l) => l.name);
  const feeTotals = totalsOf(feeLines);

  const rangeText = filters.from && filters.to
    ? `${formatDay(filters.from)} – ${formatDay(filters.to)}`
    : filters.from ? `From ${formatDay(filters.from)}` : filters.to ? `Up to ${formatDay(filters.to)}` : 'All time';

  function downloadCsv() {
    const csv = toCsv([...lines, ...feeLines].sort((a, b) => a.day.localeCompare(b.day)), (r) => rangeLabel(r));
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sales_${filters.from ?? 'start'}_to_${filters.to ?? today}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="sales">
      <div className="sales-head">
        <div>
          <h2>Sales</h2>
          <p>{rangeText} · {filters.unpaid ? 'paid and unpaid' : 'paid only'}</p>
        </div>
        <button className="btn-solid" onClick={downloadCsv} disabled={lines.length + feeLines.length === 0}>
          Download CSV
        </button>
      </div>

      {/* ---------------- Filters ---------------- */}
      <div className="card sales-filter-card">
        <button
          className="sales-filters-toggle"
          aria-expanded={filtersOpen}
          aria-controls="sales-filters"
          onClick={() => setFiltersOpen((v) => !v)}
        >
          <span>Filters{activeCount > 0 ? ` (${activeCount})` : ''}</span>
          <span aria-hidden="true">{filtersOpen ? '▴' : '▾'}</span>
        </button>
        <div id="sales-filters" className="sales-filters" data-open={filtersOpen}>
          <div className="field">
            <label htmlFor="sf-preset">Dates</label>
            <select id="sf-preset" value={preset} onChange={(e) => {
              const p = e.target.value as Preset;
              if (p === 'custom') {
                update({ preset: 'custom', from: range.from ?? today, to: range.to ?? today });
              } else {
                update({ preset: p === 'season' ? null : p, from: null, to: null });
              }
            }}>
              {PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-from">From</label>
            <input id="sf-from" type="date" value={range.from ?? ''} max={range.to ?? undefined}
              onChange={(e) => update({ preset: 'custom', from: e.target.value || null, to: range.to })} />
          </div>
          <div className="field">
            <label htmlFor="sf-to">To</label>
            <input id="sf-to" type="date" value={range.to ?? ''} min={range.from ?? undefined}
              onChange={(e) => update({ preset: 'custom', from: range.from, to: e.target.value || null })} />
          </div>
          <div className="field">
            <label htmlFor="sf-group">Group</label>
            <select id="sf-group" value={filters.group} onChange={(e) => update({ group: e.target.value === 'all' ? null : e.target.value })}>
              {GROUPS.map((g) => <option key={g.key} value={g.key}>{g.label}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-range">Range</label>
            <select id="sf-range" value={filters.range} onChange={(e) => update({ range: e.target.value === 'all' ? null : e.target.value, product: null, size: null })}>
              <option value="all">All ranges</option>
              {PRODUCT_RANGES.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-sizes">Sizes</label>
            <select id="sf-sizes" value={filters.sizes} onChange={(e) => update({ sizes: e.target.value === 'all' ? null : e.target.value, size: null })}>
              {SIZES_FILTER.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-category">Category</label>
            <select id="sf-category" value={filters.category} onChange={(e) => update({ category: e.target.value, product: null, size: null })}>
              <option value="">All categories</option>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-product">Product</label>
            <select id="sf-product" value={filters.product} onChange={(e) => update({ product: e.target.value, size: null })}>
              <option value="">All products</option>
              {filters.product && !products.includes(filters.product) && <option value={filters.product}>{filters.product}</option>}
              {products.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-size">Size</label>
            <select id="sf-size" value={filters.size} onChange={(e) => update({ size: e.target.value })}>
              <option value="">Any size</option>
              {filters.size && !sizes.includes(filters.size) && <option value={filters.size}>{filters.size}</option>}
              {sizes.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sf-channel">Channel</label>
            <select id="sf-channel" value={filters.channel} onChange={(e) => update({ channel: e.target.value === 'all' ? null : e.target.value })}>
              {CHANNELS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          </div>
          <div className="sales-toggles">
            <label className="checkbox-row">
              <input type="checkbox" checked={filters.unpaid} onChange={(e) => update({ unpaid: e.target.checked ? '1' : null })} />
              Include unpaid
            </label>
            <label className="checkbox-row">
              <input type="checkbox" checked={showFees} onChange={(e) => update({ fees: e.target.checked ? '1' : null })} />
              Show fees
            </label>
            {activeCount > 0 && (
              <button className="btn-quiet btn-mini" onClick={() => {
                setParams({});
                window.history.replaceState(window.history.state, '', '/sales');
              }}>Reset</button>
            )}
          </div>
        </div>
      </div>

      {/* ---------------- Notes ---------------- */}
      {groundGap && (
        <div className="note sales-note">
          At-the-ground sales are only recorded from {formatDay(firstGround!)}, when /sell came in.
          Before that, only online (Wix) sales are counted.
        </div>
      )}
      {fallbackLines > 0 && (
        <div className="note sales-note">
          {fallbackLines} {fallbackLines === 1 ? 'line has' : 'lines have'} no price stored on the order;
          revenue for {fallbackLines === 1 ? 'it' : 'them'} uses the stock line&rsquo;s current price.
        </div>
      )}
      {unpaidLines.length > 0 && (
        <div className="note sales-note">
          Includes {unpaidLines.length} unpaid {unpaidLines.length === 1 ? 'line' : 'lines'} worth{' '}
          {money(unpaidLines.reduce((n, l) => n + l.revenue, 0))}. Refunded orders are never counted.
        </div>
      )}

      {/* ---------------- Totals ---------------- */}
      <div className="metrics sales-metrics">
        <div className="metric"><span>Units</span><strong>{totals.units.toLocaleString('en-AU')}</strong></div>
        <div className="metric"><span>Revenue</span><strong>{money(totals.revenue)}</strong></div>
        <div className="metric"><span>Orders</span><strong>{totals.orders.toLocaleString('en-AU')}</strong></div>
        <div className="metric"><span>Customers</span><strong>{totals.customers.toLocaleString('en-AU')}</strong><small>by email</small></div>
      </div>

      {/* ---------------- Chart ---------------- */}
      <div className="card sales-block">
        <div className="card-head">
          <h2>{metric === 'units' ? 'Units' : 'Revenue'} by {period}</h2>
          <div className="sales-seg-pair">
            <Segmented
              label="Measure"
              value={metric}
              options={[{ key: 'units', label: 'Units' }, { key: 'revenue', label: 'Revenue' }]}
              onChange={(v) => update({ metric: v === 'units' ? null : v })}
            />
            <Segmented
              label="Period"
              value={period}
              options={[{ key: 'week', label: 'Week' }, { key: 'month', label: 'Month' }]}
              onChange={(v) => update({ by: v })}
            />
          </div>
        </div>
        {lines.length === 0
          ? <div className="empty">No sales match these filters.</div>
          : <BarChart buckets={buckets} metric={metric} />}
      </div>

      {/* ---------------- Breakdowns ---------------- */}
      <div className="sales-breakdowns">
        <Breakdown title="By category" rows={byCategory} metric={metric} />
        <Breakdown title="By range" rows={byRange} metric={metric} />
        <Breakdown title="By channel" rows={byChannel} metric={metric} />
      </div>

      {/* ---------------- Product table ---------------- */}
      <div className="card sales-block">
        <div className="card-head">
          <h2>Products</h2>
          <span className="sales-muted">{productRows.length} {productRows.length === 1 ? 'product' : 'products'} · tap a row for sizes</span>
        </div>
        {productRows.length === 0 ? <div className="empty">No sales match these filters.</div> : (
          <div className="sales-table-wrap">
            <table className="sales-table">
              <thead>
                <tr>
                  {SORTS.map((s) => (
                    <th
                      key={s.key}
                      className={`sales-th-sort ${s.numeric ? 'num' : ''} ${s.key === 'category' || s.key === 'range' ? 'sales-col-wide' : ''}`}
                      aria-sort={sortKey === s.key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    >
                      <button className="sales-sort" onClick={() => setSort(s.key)}>
                        {s.label}
                        <span aria-hidden="true" className="sales-sort-arrow">
                          {sortKey === s.key ? (sortDir === 'asc' ? '▲' : '▼') : ''}
                        </span>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {productRows.map((p) => {
                  const open = expanded.has(p.key);
                  return (
                    <ProductRows
                      key={p.key}
                      product={p}
                      open={open}
                      sizes={open ? sizesOf(p.key) : []}
                      onToggle={() => setExpanded((prev) => {
                        const next = new Set(prev);
                        if (next.has(p.key)) next.delete(p.key); else next.add(p.key);
                        return next;
                      })}
                    />
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td className="sales-col-wide"></td>
                  <td className="sales-col-wide"></td>
                  <td className="num">{totals.units}</td>
                  <td className="num">{money(totals.revenue)}</td>
                  <td className="num">{totals.orders}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* ---------------- Fees ---------------- */}
      {showFees && (
        <div className="card sales-block">
          <div className="card-head">
            <h2>Fees (not stock)</h2>
            <span className="sales-muted">Dates, group, channel and paid filters apply</span>
          </div>
          {feeRows.length === 0 ? <div className="empty">No fees in this view.</div> : (
            <div className="sales-table-wrap">
              <table className="sales-table">
                <thead><tr><th>Fee</th><th className="num">Units</th><th className="num">Revenue</th><th className="num">Orders</th></tr></thead>
                <tbody>
                  {feeRows.map((f) => (
                    <tr key={f.key}><td>{f.label}</td><td className="num">{f.units}</td><td className="num">{money(f.revenue)}</td><td className="num">{f.orders}</td></tr>
                  ))}
                </tbody>
                {feeRows.length > 1 && (
                  <tfoot><tr><td>Total</td><td className="num">{feeTotals.units}</td><td className="num">{money(feeTotals.revenue)}</td><td className="num">{feeTotals.orders}</td></tr></tfoot>
                )}
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ProductRows({ product, open, sizes, onToggle }: {
  product: { key: string; category: string; range: string; units: number; revenue: number; orders: number; retired: boolean };
  open: boolean;
  sizes: { key: string; units: number; revenue: number; orders: number }[];
  onToggle: () => void;
}) {
  return (
    <>
      <tr className="sales-product-row" data-open={open}>
        <td className="sales-product-cell">
          <button className="sales-expand" aria-expanded={open} onClick={onToggle}>
            <span aria-hidden="true" className="sales-caret">{open ? '▾' : '▸'}</span>
            <span>{product.key}{product.retired && <span className="sales-muted"> (retired)</span>}</span>
          </button>
        </td>
        <td className="sales-col-wide">{product.category}</td>
        <td className="sales-col-wide">{product.range}</td>
        <td className="num">{product.units}</td>
        <td className="num">{money(product.revenue)}</td>
        <td className="num">{product.orders}</td>
      </tr>
      {open && sizes.map((s) => (
        <tr key={s.key} className="sales-size-row">
          <td><span className="sales-size">{s.key}</span></td>
          <td className="sales-col-wide"></td>
          <td className="sales-col-wide"></td>
          <td className="num">{s.units}</td>
          <td className="num">{money(s.revenue)}</td>
          <td className="num">{s.orders}</td>
        </tr>
      ))}
    </>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { key: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div className="sales-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.key} data-active={o.key === value} aria-pressed={o.key === value} onClick={() => onChange(o.key)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Breakdown({ title, rows, metric }: {
  title: string; rows: { key: string; label: string; units: number; revenue: number }[]; metric: Metric;
}) {
  const total = rows.reduce((n, r) => n + r[metric], 0);
  const sorted = [...rows].sort((a, b) => b[metric] - a[metric] || a.label.localeCompare(b.label));
  return (
    <div className="card">
      <div className="card-head"><h2>{title}</h2></div>
      {sorted.length === 0 ? <div className="empty">Nothing here.</div> : (
        <ul className="sales-breakdown">
          {sorted.map((r) => {
            const share = total > 0 ? r[metric] / total : 0;
            return (
              <li key={r.key}>
                <div className="sales-breakdown-line">
                  <span>{r.label}</span>
                  <span className="sales-breakdown-fig">
                    {r.units} {r.units === 1 ? 'unit' : 'units'} · {money(r.revenue)} · {Math.round(share * 100)}%
                  </span>
                </div>
                <div className="sales-share" aria-hidden="true"><span style={{ width: `${share * 100}%` }} /></div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---- Bar chart --------------------------------------------------------------
// One series, so no legend: the card title names it. Plain SVG sized to
// its container in pixels, so text never scales with the viewBox.

function niceStep(max: number): number {
  if (max <= 0) return 1;
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

function compactMoney(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  return `$${Math.round(n)}`;
}

function BarChart({ buckets, metric }: { buckets: Bucket[]; metric: Metric }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const height = 220;
  const m = { top: 12, right: 12, bottom: 26, left: metric === 'revenue' ? 52 : 36 };
  const plotW = Math.max(0, width - m.left - m.right);
  const plotH = height - m.top - m.bottom;
  const max = Math.max(0, ...buckets.map((b) => b[metric]));
  const step = niceStep(max);
  const top = Math.max(step, Math.ceil(max / step) * step);
  const ticks: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);

  const band = buckets.length ? plotW / buckets.length : 0;
  const gap = Math.max(2, band * 0.25);
  const barW = Math.max(1, band - gap);
  const y = (v: number) => m.top + plotH - (v / top) * plotH;
  const fmt = (v: number) => (metric === 'revenue' ? compactMoney(v) : String(Math.round(v)));

  const maxLabels = Math.max(1, Math.floor(plotW / 64));
  const every = Math.max(1, Math.ceil(buckets.length / maxLabels));
  const total = buckets.reduce((n, b) => n + b[metric], 0);

  const hb = hover !== null ? buckets[hover] : null;
  const hx = hover !== null ? m.left + band * hover + band / 2 : 0;

  return (
    <div className="sales-chart" ref={wrapRef} onMouseLeave={() => setHover(null)}>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`${metric === 'units' ? 'Units' : 'Revenue'} across ${buckets.length} periods, ${metric === 'revenue' ? money(total) : `${total} units`} in total. The product table below has the figures.`}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.left} x2={width - m.right} y1={y(t)} y2={y(t)} className={t === 0 ? 'sales-axis' : 'sales-grid'} />
              <text x={m.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="sales-tick">{fmt(t)}</text>
            </g>
          ))}
          {buckets.map((b, i) => {
            const v = b[metric];
            const x = m.left + band * i + gap / 2;
            const base = y(0);
            const h = base - y(v);
            const r = Math.min(4, barW / 2, h);
            const top = base - h;
            const d = h <= 0 ? '' :
              `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + barW - r}Q${x + barW},${top} ${x + barW},${top + r}V${base}Z`;
            return (
              <g key={b.start}>
                {d && <path d={d} className="sales-bar" data-hover={hover === i} />}
                {i % every === 0 && (
                  <text x={m.left + band * i + band / 2} y={height - 8} textAnchor="middle" className="sales-tick">{b.label}</text>
                )}
                {/* Hit target: the whole column, far bigger than a thin bar. */}
                <rect
                  x={m.left + band * i} y={m.top} width={band} height={plotH}
                  fill="transparent"
                  onMouseEnter={() => setHover(i)}
                  onTouchStart={() => setHover(i)}
                />
              </g>
            );
          })}
        </svg>
      )}
      {hb && (
        <div
          className="sales-tooltip"
          style={{ left: Math.min(Math.max(hx, 80), width - 80), top: Math.max(0, y(hb[metric]) - 8) }}
          role="status"
        >
          <strong>{hb.tooltip}</strong>
          <span>{hb.units} {hb.units === 1 ? 'unit' : 'units'} · {money(hb.revenue)}</span>
        </div>
      )}
    </div>
  );
}
