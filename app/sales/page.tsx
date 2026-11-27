import { redirect } from 'next/navigation';
import { createServerSupabase } from '@/lib/supabase-server';
import { resolveViewer } from '@/lib/member';
import Header from '@/components/Header';
import NotOnCommitteeList from '@/components/NotOnCommitteeList';
import SalesView from '@/components/SalesView';
import type { SaleSourceRow } from '@/lib/sales';

export const dynamic = 'force-dynamic';

const COLUMNS =
  'id, reference, quantity, unit_price, payment_status, source, ordered_at, order_group, customer_name, customer_email, wix_order_id, wix_order_number, sale_id, ' +
  'stock_items!stock_item_id(name, size, category, price, product_range, non_stock, retired_at)';

const PAGE = 1000;

// Admin-only for now. The role check happens here, on the server, before
// a single order is read: the Sales tab being hidden from helpers is not
// the access control. Read-only: nothing on this page writes anything.
export default async function SalesPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const viewer = await resolveViewer();
  if (!viewer) redirect('/login');
  if (!viewer.member) return <NotOnCommitteeList email={viewer.email} />;
  if (viewer.member.role !== 'admin') redirect('/');

  // Cookie-bound client: an admin passes RLS on orders and stock_items,
  // so there is no need for the service role. Paged, because PostgREST
  // caps a response (1000 rows by default) without saying so.
  const supabase = createServerSupabase();
  const rows: SaleSourceRow[] = [];
  let error: string | null = null;
  for (let from = 0; ; from += PAGE) {
    const { data, error: e } = await supabase
      .from('orders')
      .select(COLUMNS)
      .order('ordered_at')
      .order('id')
      .range(from, from + PAGE - 1);
    if (e) { error = e.message; break; }
    rows.push(...((data ?? []) as unknown as SaleSourceRow[]));
    if (!data || data.length < PAGE) break;
  }

  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(searchParams)) {
    if (typeof v === 'string') params[k] = v;
    else if (Array.isArray(v) && v[0]) params[k] = v[0];
  }

  return (
    <>
      <Header userEmail={viewer.member.email} fullName={viewer.member.full_name} role={viewer.member.role} />
      <div className="shell">
        {error
          ? <div className="note note-bad">Could not load orders: {error}</div>
          : <SalesView rows={rows} initialParams={params} />}
      </div>
    </>
  );
}
