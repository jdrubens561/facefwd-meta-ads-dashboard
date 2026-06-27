import { useQueries } from "@tanstack/react-query";

import { supabase } from "@/integrations/supabase/client";

// Per-ad-id landing-page performance pulled from GA4 Data API. The
// admin-meta-launch-ad edge fn appends `?ad_id=<backlog_id>` to every launched
// ad's destination URL; we dimension GA4 reports on pagePathPlusQueryString
// and parse the ad_id out of each row. Same ad_id can appear across several
// rows because fbclid / utm_* params make the full URL unique per click —
// we aggregate.
//
// Two GA4 queries run in parallel and are merged client-side:
//   - ad_backlog_performance: session-level metrics (sessions, users,
//     pageviews, engagement, engaged sessions → used to derive bounce rate)
//   - ad_backlog_events: event-level counts (scroll-depth events,
//     cta-click events, view events)
//
// Only ads launched AFTER the ad_id append shipped will show up here. Older
// campaigns (including any live ads launched before that fix) will not.
export interface AdPerformanceRow {
  sessions: number;
  users: number;
  pageviews: number;
  avgEngagementSeconds: number;
  engagedSessions: number;
  bounceRate: number;         // 0..1
  scrollEvents: number;       // total count of profession_landing_scroll_depth events (25/50/75/100 firings summed)
  ctaClicks: number;          // profession_cta_clicked events — Start / See pricing button clicks
  views: number;              // profession_landing_viewed (sanity check vs pageviews)
}

export type AdPerformanceMap = Map<number, AdPerformanceRow>;

interface GA4RawResponse {
  rows?: Array<{
    dimensionValues?: Array<{ value?: string }>;
    metricValues?: Array<{ value?: string }>;
  }>;
  error?: string;
}

// Range spec: either a rolling N-day window (`days: 7`), or explicit
// YYYY-MM-DD since/until dates that let callers line up with an external
// query (e.g. the Meta ads pull range on the admin dashboard). If both are
// given, since/until win.
export type AdBacklogPerformanceRange =
  | { days: number; since?: undefined; until?: undefined }
  | { days?: undefined; since: string; until: string };

function parseAdId(pagePathPlusQueryString: string): number | null {
  try {
    // GA4 gives us strings like "/for/executive-coaches?ad_id=15&fbclid=..."
    // URL constructor needs a base; prepend a dummy host so it parses.
    const url = new URL(pagePathPlusQueryString, "https://dummy.local");
    const raw = url.searchParams.get("ad_id");
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

interface AccumRow {
  sessions: number;
  users: number;
  pageviews: number;
  engSeconds: number;
  engaged: number;
  scrollEvents: number;
  ctaClicks: number;
  views: number;
}

function emptyAccum(): AccumRow {
  return {
    sessions: 0, users: 0, pageviews: 0, engSeconds: 0, engaged: 0,
    scrollEvents: 0, ctaClicks: 0, views: 0,
  };
}

function mergeResponses(perf: GA4RawResponse | null, events: GA4RawResponse | null): AdPerformanceMap {
  const accum = new Map<number, AccumRow>();

  // Session-level metrics from ad_backlog_performance.
  for (const row of perf?.rows ?? []) {
    const path = row.dimensionValues?.[0]?.value ?? "";
    const adId = parseAdId(path);
    if (adId == null) continue;
    const cur = accum.get(adId) ?? emptyAccum();
    cur.sessions += Number(row.metricValues?.[0]?.value ?? 0);
    cur.users += Number(row.metricValues?.[1]?.value ?? 0);
    cur.engSeconds += Number(row.metricValues?.[2]?.value ?? 0);
    cur.engaged += Number(row.metricValues?.[3]?.value ?? 0);
    cur.pageviews += Number(row.metricValues?.[4]?.value ?? 0);
    accum.set(adId, cur);
  }

  // Event-level pivots from ad_backlog_events.
  for (const row of events?.rows ?? []) {
    const path = row.dimensionValues?.[0]?.value ?? "";
    const eventName = row.dimensionValues?.[1]?.value ?? "";
    const adId = parseAdId(path);
    if (adId == null) continue;
    const cur = accum.get(adId) ?? emptyAccum();
    const count = Number(row.metricValues?.[0]?.value ?? 0);
    if (eventName === "profession_landing_scroll_depth") cur.scrollEvents += count;
    else if (eventName === "profession_cta_clicked") cur.ctaClicks += count;
    else if (eventName === "profession_landing_viewed") cur.views += count;
    accum.set(adId, cur);
  }

  const map: AdPerformanceMap = new Map();
  for (const [adId, v] of accum) {
    map.set(adId, {
      sessions: v.sessions,
      users: v.users,
      pageviews: v.pageviews,
      avgEngagementSeconds: v.sessions > 0 ? v.engSeconds / v.sessions : 0,
      engagedSessions: v.engaged,
      bounceRate: v.sessions > 0 ? 1 - v.engaged / v.sessions : 0,
      scrollEvents: v.scrollEvents,
      ctaClicks: v.ctaClicks,
      views: v.views,
    });
  }
  return map;
}

function rangeBody(range: AdBacklogPerformanceRange, type: string): Record<string, unknown> {
  const body: Record<string, unknown> = { type };
  if (range.since && range.until) {
    body.since = range.since;
    body.until = range.until;
  } else if (typeof range.days === "number") {
    body.days = range.days;
  }
  return body;
}

export function useAdBacklogPerformance(range: AdBacklogPerformanceRange = { days: 7 }) {
  const rangeKey = [range.since ?? null, range.until ?? null, range.days ?? null];

  const queries = useQueries({
    queries: [
      {
        queryKey: ["ad-backlog-performance", "perf", ...rangeKey],
        queryFn: async (): Promise<GA4RawResponse> => {
          const { data, error } = await supabase.functions.invoke("ga4-query", {
            body: rangeBody(range, "ad_backlog_performance"),
          });
          if (error) throw error;
          return data as GA4RawResponse;
        },
        staleTime: 60_000,
        refetchInterval: 120_000,
        refetchOnWindowFocus: true,
      },
      {
        queryKey: ["ad-backlog-performance", "events", ...rangeKey],
        queryFn: async (): Promise<GA4RawResponse> => {
          const { data, error } = await supabase.functions.invoke("ga4-query", {
            body: rangeBody(range, "ad_backlog_events"),
          });
          if (error) throw error;
          return data as GA4RawResponse;
        },
        staleTime: 60_000,
        refetchInterval: 120_000,
        refetchOnWindowFocus: true,
      },
    ],
  });

  const [perfQuery, eventsQuery] = queries;
  const data = perfQuery.data || eventsQuery.data
    ? mergeResponses(perfQuery.data ?? null, eventsQuery.data ?? null)
    : undefined;

  return {
    data,
    isLoading: perfQuery.isLoading || eventsQuery.isLoading,
    isError: perfQuery.isError || eventsQuery.isError,
    error: perfQuery.error ?? eventsQuery.error ?? null,
  };
}
