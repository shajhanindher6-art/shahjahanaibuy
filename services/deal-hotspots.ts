/**
 * Deal Hotspots Calendar — pure, built ONLY from recorded events.
 *
 * Events are two kinds, both real database rows:
 *   - price drops: point-to-point decreases in `price_history`
 *     (computed with lib/price-trend's computePriceDrops, per product);
 *   - deal starts: a row in `deals` whose start_at falls on that day
 *     (a deal window opening — the date a deal became available).
 *
 * There are NO probability claims here. The recorded history covers
 * roughly 30 days, so a "high-probability discount window" or any
 * seasonal forecast would be fabrication. The calendar shows
 * RECORDED drops only, and every render carries the coverage note:
 * "Based on N days of recorded price history — seasonal patterns
 * need a full year of data." Months with no events are simply not
 * listed; days with no events are plain cells, never zero-filled
 * claims.
 *
 * Phase 5.5 Task A — historical vs live: the day cells and
 * `totalDeals` are HISTORY (deal-start events, live or expired);
 * `activeDeals` / `expiredDeals` split those events by whether
 * the deal window has ended. Never read `totalDeals` as live
 * offers — read `activeDeals`.
 */

export interface HotspotDropEvent {
  /** ISO date of the lower (newer) point. */
  date: string;
  productId: string;
}

export interface HotspotDealEvent {
  /** ISO date the deal started. */
  date: string;
  dealId: string;
  /**
   * Phase 5.5 Task A — ISO end of the deal window, when known.
   * The calendar is a HISTORICAL record: a deal-start event stays
   * on its day even after the deal ends. `endAt` is what lets the
   * builder tell a still-live offer from a past one — an event
   * with a missing or unparseable end is never counted active
   * (fail-safe, same rule as `isDealExpired`).
   */
  endAt?: string | null;
}

export interface HotspotDay {
  /** YYYY-MM-DD (local calendar date of the event). */
  date: string;
  drops: number;
  deals: number;
}

export interface HotspotMonth {
  year: number;
  /** 0-based month (0 = January), matching Date.getMonth(). */
  month: number;
  days: HotspotDay[];
  totalDrops: number;
  totalDeals: number;
}

export interface DealHotspots {
  /** Months with at least one event, newest first. */
  months: HotspotMonth[];
  totalDrops: number;
  /**
   * Historical deal-start events (all of them, live or expired):
   * the calendar records that a deal STARTED on a day, so an
   * expired deal's start cell is historically correct and stays.
   */
  totalDeals: number;
  /**
   * Phase 5.5 Task A — deal-start events whose deal window has
   * NOT ended yet at `now` (end_at strictly after now). This is
   * the only hotspot count that may be read as "live offers";
   * `totalDeals` is history, not liveness.
   */
  activeDeals: number;
  /**
   * Phase 5.5 Task A — deal-start events whose deal window HAS
   * ended at `now`. Events with a missing or unparseable end_at
   * count in `totalDeals` (the start really happened) but in
   * neither `activeDeals` nor `expiredDeals` — their liveness is
   * unknown, never guessed.
   */
  expiredDeals: number;
  /** Days spanned by the recorded price history (0 when none). */
  historyDays: number;
  coverageNote: string;
}

function dayKey(iso: string): string | null {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildDealHotspots(args: {
  drops: HotspotDropEvent[];
  deals: HotspotDealEvent[];
  /** ISO start of the recorded price history, or null when none. */
  historyStart: string | null;
  /** ISO end of the recorded price history, or null when none. */
  historyEnd: string | null;
  /**
   * Phase 5.5 Task A — the instant liveness is judged at
   * (defaults to now). Boundary: end_at == now counts as expired.
   */
  now?: Date;
}): DealHotspots {
  const { drops, deals, historyStart, historyEnd } = args;
  const nowMs = (args.now ?? new Date()).getTime();

  const dayMap = new Map<string, { drops: number; deals: number }>();
  const bump = (date: string, field: 'drops' | 'deals') => {
    const key = dayKey(date);
    if (!key) return;
    const entry = dayMap.get(key) ?? { drops: 0, deals: 0 };
    entry[field] += 1;
    dayMap.set(key, entry);
  };
  for (const d of drops) bump(d.date, 'drops');
  for (const d of deals) bump(d.date, 'deals');

  const monthMap = new Map<string, HotspotMonth>();
  for (const [date, counts] of [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [y, m] = date.split('-').map(Number);
    const key = `${y}-${m}`;
    let month = monthMap.get(key);
    if (!month) {
      month = { year: y, month: m - 1, days: [], totalDrops: 0, totalDeals: 0 };
      monthMap.set(key, month);
    }
    month.days.push({ date, drops: counts.drops, deals: counts.deals });
    month.totalDrops += counts.drops;
    month.totalDeals += counts.deals;
  }

  const months = [...monthMap.values()].sort(
    (a, b) => b.year - a.year || b.month - a.month
  );

  const startMs = historyStart ? new Date(historyStart).getTime() : NaN;
  const endMs = historyEnd ? new Date(historyEnd).getTime() : NaN;
  const historyDays =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? Math.max(1, Math.ceil((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1)
      : 0;

  const coverageNote =
    historyDays > 0
      ? `Based on ${historyDays} day${historyDays === 1 ? '' : 's'} of recorded price history — seasonal patterns need a full year of data.`
      : 'No recorded price history yet — no hotspots to show.';

  // Phase 5.5 Task A — split the historical deal-start events
  // into still-live vs already-ended offers. The day cells above
  // stay historical (a start event is a fact even after expiry);
  // only these two counts speak about liveness, and an event
  // whose end is unknown counts in neither.
  const validDealEvents = deals.filter((d) => dayKey(d.date) !== null);
  let activeDeals = 0;
  let expiredDeals = 0;
  for (const d of validDealEvents) {
    if (d.endAt === undefined || d.endAt === null) continue;
    const endMs = new Date(d.endAt).getTime();
    if (!Number.isFinite(endMs)) continue;
    if (endMs > nowMs) activeDeals += 1;
    else expiredDeals += 1;
  }

  return {
    months,
    totalDrops: drops.filter((d) => dayKey(d.date) !== null).length,
    totalDeals: validDealEvents.length,
    activeDeals,
    expiredDeals,
    historyDays,
    coverageNote,
  };
}
