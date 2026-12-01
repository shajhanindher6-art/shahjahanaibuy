/**
 * Deals page — server shell (Cycle 5, M-16/M-20).
 *
 * The interactive page lives in
 * components/deals/deals-page-client.tsx. This shell fetches the
 * first page of ranked deals server-side (the same
 * getCachedRankedDeals the /api/v1/deals/ranked route serves, so
 * the SSR rows and the API rows are the same data) and passes them
 * as `initialDeals`, so crawlers and no-JS visitors see real deal
 * cards in the HTML instead of a loading spinner. The expiry rule
 * is enforced at the source: the cached ranked path drops expired
 * rows after hydration and before scoring (isDealExpired — end ==
 * now is expired), the fresh-ranking path filters
 * `.gt('end_at', now)`, and getDeals filters `.gt('end_at', now)`
 * (services/commerce.ts) — expired demo deals never reach this
 * page. When the server fetch fails or returns nothing, no
 * `initialDeals` are passed and the client component fetches
 * exactly as before (honest empty/loading states, never invented
 * deals). Filters, sorting, the coupons tab and pagination stay
 * client-side in the client component.
 *
 * force-dynamic: the list is read at request time. A static
 * prerender at build time would run against placeholder env and
 * bake in an empty list.
 */

import { createSupabaseServerClient } from '@/lib/supabase/server';
import { getCachedRankedDeals } from '@/services/ai-deals';
import DealsPageClient, {
  type RankedDeal,
} from '@/components/deals/deals-page-client';

export const dynamic = 'force-dynamic';

export default async function DealsPage() {
  // First page, default view (limit 30 — the same page size the
  // client fetches for the unfiltered view).
  let initialDeals: RankedDeal[] | undefined;
  try {
    const supabase = await createSupabaseServerClient();
    const result = await getCachedRankedDeals(supabase, { limit: 30 });
    if (result.deals.length > 0) {
      // Same payload shape the client already consumes from
      // /api/v1/deals/ranked (the route returns this result
      // unchanged), so the cast is a re-typing of an identical
      // wire shape, not a new mapping.
      initialDeals = result.deals as unknown as RankedDeal[];
    }
  } catch {
    // Server fetch failed — the client component fetches as before.
    initialDeals = undefined;
  }

  return <DealsPageClient initialDeals={initialDeals} />;
}
