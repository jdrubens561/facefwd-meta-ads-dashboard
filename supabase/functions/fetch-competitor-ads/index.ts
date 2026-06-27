// fetch-competitor-ads
//
// Calls Apify's Facebook Ads Library scraper for each tracked competitor
// (public.competitor_pages where is_active=true), upserts the results into
// public.competitor_ads, diffs against last scrape to find new + killed ads,
// and posts a digest to Slack.
//
// Background: Meta's official Ad Library API rejects FaceFWD's app for
// commercial competitor research. Apify scrapes the public Ad Library
// website and exposes the same data via API. See
// supabase/migrations/20260515120000_competitor_ads_tracking.sql for the
// schema and the rationale.
//
// Auth: either cron-secret (header `x-cron-secret`) or admin JWT.
// One-shot manual invocation also supported via service-role bearer.
//
// Env vars required:
//   APIFY_API_TOKEN           — get from apify.com → Settings → Integrations
//   APIFY_FB_ADS_ACTOR        — optional; defaults to apify~facebook-ads-scraper
//   COMPETITOR_ADS_SLACK_CHANNEL — optional; defaults to #app-errors (C0AQRNF4UBB)
//   SLACK_BOT_TOKEN           — already set (reused from error-alerting)
//   CRON_SECRET          — reused for auth gate on this fn

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { alertSlackOnError } from "../_shared/error-alerting.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

const LOG = "[fetch-competitor-ads]";
const DEFAULT_ACTOR = "apify~facebook-ads-scraper";
const DEFAULT_SLACK_CHANNEL = "C0AQRNF4UBB"; // #app-errors fallback

interface CompetitorPage {
  id: string;
  page_name: string;
  search_url: string;
  fb_page_id: string | null;
}

// Apify's Facebook Ads Scraper returns camelCase fields. We map to our
// snake_case DB schema in normalizeAd().
interface ApifyAdRecord {
  adArchiveID?: string;
  adArchiveId?: string;
  pageID?: string;
  pageId?: string;
  pageName?: string;
  startDate?: number | string;
  endDate?: number | string;
  startDateFormatted?: string;
  endDateFormatted?: string;
  isActive?: boolean;
  publisherPlatform?: string[];
  targetedOrReachedCountries?: string[];
  snapshot?: {
    pageName?: string;
    pageId?: string;
    body?: { text?: string };
    caption?: string;
    title?: string;
    linkUrl?: string;
    ctaText?: string;
    ctaType?: string;
    displayFormat?: string;
    cards?: unknown[];
  };
  [key: string]: unknown;
}

interface CompetitorScrapeResult {
  competitor: string;
  scraped: number;
  inserted: number;
  updated: number;
  killed: number;
  errors: string[];
  sample_keys?: string[];
  sample_record?: Record<string, unknown>;
}

function pickString(...vals: Array<string | string[] | undefined | null>): string | null {
  for (const v of vals) {
    if (Array.isArray(v)) {
      const first = v.find((s) => typeof s === "string" && s.length > 0);
      if (first) return first;
    } else if (typeof v === "string" && v.length > 0) {
      return v;
    }
  }
  return null;
}

function pickDate(...vals: Array<string | undefined | null>): string | null {
  for (const v of vals) {
    if (!v) continue;
    // Accept ISO datetime or yyyy-mm-dd. Normalize to date.
    const d = new Date(v);
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  return null;
}

function normalizeAd(raw: ApifyAdRecord, competitorPageId: string) {
  const adArchiveId = raw.adArchiveID ?? raw.adArchiveId;
  if (!adArchiveId) return null;
  const snap = raw.snapshot ?? {};
  return {
    ad_archive_id: String(adArchiveId),
    competitor_page_id: competitorPageId,
    fb_page_id: raw.pageID ?? raw.pageId ?? snap.pageId ?? null,
    fb_page_name: raw.pageName ?? snap.pageName ?? null,
    body_text: snap.body?.text ?? null,
    link_title: snap.title ?? null,
    link_description: snap.caption ?? null,
    link_url: snap.linkUrl ?? null,
    snapshot_url: `https://www.facebook.com/ads/library/?id=${adArchiveId}`,
    display_format: snap.displayFormat ?? null,
    cta_type: snap.ctaType ?? null,
    cta_text: snap.ctaText ?? null,
    start_date: pickDate(raw.startDateFormatted, typeof raw.startDate === "number" ? new Date(raw.startDate * 1000).toISOString() : raw.startDate as string | undefined),
    end_date: pickDate(raw.endDateFormatted, typeof raw.endDate === "number" ? new Date(raw.endDate * 1000).toISOString() : raw.endDate as string | undefined),
    is_active: raw.isActive ?? true,
    publisher_platforms: raw.publisherPlatform ?? null,
    target_locations: raw.targetedOrReachedCountries ?? null,
    languages: null,
    last_seen_at: new Date().toISOString(),
    raw_data: raw,
  };
}

// Drop ads that aren't from the actual competitor page. Keyword search in
// Apify returns ANY ad mentioning the keyword (including unrelated brands
// that drop the competitor's name in their copy). Match by page name —
// case-insensitive, substring — which handles "HeyGen" vs "HeyGen Inc"
// while still rejecting "Kong" or random advertisers.
function adMatchesCompetitor(raw: ApifyAdRecord, competitorName: string): boolean {
  const candidates = [
    raw.pageName,
    raw.snapshot?.pageName,
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
  const target = competitorName.toLowerCase().replace(/\s+/g, "");
  return candidates.some((c) => c.toLowerCase().replace(/\s+/g, "").includes(target));
}

async function callApifyScraper(
  page: CompetitorPage,
  apifyToken: string,
  actor: string,
): Promise<ApifyAdRecord[]> {
  // run-sync-get-dataset-items: blocks until the actor finishes and returns
  // the dataset directly. Saves us the run + poll dance for a one-shot job.
  // Apify timeouts default ~3min; we ask for 60 items per competitor which
  // typically completes well within that.
  const url = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${apifyToken}`;
  // Apify's facebook-ads-scraper expects startUrls as [{url:string}] objects,
  // not a flat urls array (the latter is the convention for some other Apify
  // actors, but not this one). resultsLimit caps per-URL extraction.
  const input = {
    startUrls: [{ url: page.search_url }],
    resultsLimit: 60,
    country: "US",
    activeStatus: "active",
  };

  console.log(`${LOG} ${page.page_name}: calling Apify actor=${actor}`);
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Apify ${resp.status}: ${text.slice(0, 200)}`);
  }

  const data = await resp.json();
  if (!Array.isArray(data)) {
    throw new Error(`Apify returned non-array: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data as ApifyAdRecord[];
}

async function processCompetitor(
  supabase: ReturnType<typeof createClient>,
  page: CompetitorPage,
  apifyToken: string,
  actor: string,
): Promise<CompetitorScrapeResult> {
  const result: CompetitorScrapeResult = {
    competitor: page.page_name,
    scraped: 0,
    inserted: 0,
    updated: 0,
    killed: 0,
    errors: [],
  };

  let rawAds: ApifyAdRecord[];
  try {
    rawAds = await callApifyScraper(page, apifyToken, actor);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(msg);
    return result;
  }
  // Filter out keyword-match-but-different-brand ads before counting/upserting
  const filtered = rawAds.filter((r) => adMatchesCompetitor(r, page.page_name));
  result.scraped = filtered.length;
  if (filtered.length === 0 && rawAds.length > 0) {
    result.sample_record = rawAds[0];
    result.errors.push(
      `${rawAds.length} ads returned but none match page_name~="${page.page_name}". Distinct pageNames seen: ${
        [...new Set(rawAds.map((r) => r.pageName ?? r.snapshot?.pageName).filter(Boolean))].slice(0, 10).join(", ")
      }`,
    );
  }

  // Get existing active ads for this competitor so we can mark "killed" ones
  // (in DB as active, not in this scrape).
  const { data: existingActive } = await supabase
    .from("competitor_ads")
    .select("ad_archive_id")
    .eq("competitor_page_id", page.id)
    .eq("is_active", true);
  const existingActiveIds = new Set(
    (existingActive ?? []).map((r: { ad_archive_id: string }) => r.ad_archive_id),
  );

  // Normalize + upsert
  const seenIds = new Set<string>();
  const today = new Date().toISOString().slice(0, 10);
  for (const raw of filtered) {
    const norm = normalizeAd(raw, page.id);
    if (!norm) continue;
    seenIds.add(norm.ad_archive_id);

    const wasExisting = existingActiveIds.has(norm.ad_archive_id);
    const { error } = await supabase.from("competitor_ads").upsert(norm, {
      onConflict: "ad_archive_id",
    });
    if (error) {
      result.errors.push(`upsert ${norm.ad_archive_id}: ${error.message}`);
      continue;
    }
    if (wasExisting) result.updated++;
    else result.inserted++;
  }

  // Mark missing-but-previously-active ads as killed
  const killed = [...existingActiveIds].filter((id) => !seenIds.has(id));
  if (killed.length > 0) {
    const { error: killErr } = await supabase
      .from("competitor_ads")
      .update({ is_active: false, end_date: today })
      .in("ad_archive_id", killed);
    if (killErr) result.errors.push(`mark killed: ${killErr.message}`);
    else result.killed = killed.length;
  }

  // Stamp the competitor page row with the scrape result
  await supabase
    .from("competitor_pages")
    .update({
      last_scraped_at: new Date().toISOString(),
      last_ad_count: result.scraped,
      fb_page_id: page.fb_page_id ?? (rawAds[0]?.page_id ?? null),
    })
    .eq("id", page.id);

  return result;
}

async function postSlackDigest(results: CompetitorScrapeResult[]): Promise<void> {
  const slackToken = Deno.env.get("SLACK_BOT_TOKEN");
  if (!slackToken) return;
  const channel = Deno.env.get("COMPETITOR_ADS_SLACK_CHANNEL") ?? DEFAULT_SLACK_CHANNEL;

  const totalNew = results.reduce((s, r) => s + r.inserted, 0);
  const totalKilled = results.reduce((s, r) => s + r.killed, 0);
  const totalActive = results.reduce((s, r) => s + r.scraped, 0);

  const lines = [
    `*:bar_chart: Competitor ad scan*`,
    ``,
    `*${totalNew}* new ads launched, *${totalKilled}* killed, *${totalActive}* currently active`,
    ``,
  ];
  for (const r of results) {
    const status = r.errors.length ? " :warning:" : "";
    lines.push(
      `\`${r.competitor}\`: ${r.scraped} active · ${r.inserted} new · ${r.killed} killed${status}`,
    );
    if (r.errors.length) {
      for (const e of r.errors.slice(0, 2)) lines.push(`    \`${e.slice(0, 150)}\``);
    }
  }

  await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${slackToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel, text: lines.join("\n"), unfurl_links: false }),
  });
}

async function authenticate(req: Request, supabase: ReturnType<typeof createClient>): Promise<Response | null> {
  // Cron secret path
  const cronSecret = req.headers.get("x-cron-secret");
  const expected = Deno.env.get("CRON_SECRET");
  if (cronSecret && expected && cronSecret === expected) return null;

  // Admin JWT path
  const auth = req.headers.get("Authorization") ?? "";
  if (auth.startsWith("Bearer ")) {
    const jwt = auth.slice(7).trim();
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    // Allow service-role calls for manual admin invocation
    if (serviceKey && jwt === serviceKey) return null;
    try {
      const { data } = await supabase.auth.getUser(jwt);
      if (data?.user) {
        const { data: profile } = await supabase
          .from("profiles")
          .select("user_type")
          .eq("id", data.user.id)
          .maybeSingle();
        if (profile?.user_type === "admin") return null;
      }
    } catch (_) {
      /* fall through to 401 */
    }
  }

  return new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false },
  });

  const authReject = await authenticate(req, supabase);
  if (authReject) return authReject;

  const apifyToken = Deno.env.get("APIFY_API_TOKEN");
  if (!apifyToken) {
    return new Response(
      JSON.stringify({
        error: "APIFY_API_TOKEN not configured",
        setup_hint: "Run: supabase secrets set APIFY_API_TOKEN=<token> --project-ref YOUR_PROJECT",
      }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  const actor = Deno.env.get("APIFY_FB_ADS_ACTOR") ?? DEFAULT_ACTOR;

  // Allow targeting a single competitor via body — useful for manual runs
  let onlyCompetitor: string | null = null;
  try {
    const body = await req.json();
    if (typeof body?.competitor === "string") onlyCompetitor = body.competitor;
  } catch {
    // No body — full sweep
  }

  let query = supabase
    .from("competitor_pages")
    .select("id, page_name, search_url, fb_page_id")
    .eq("is_active", true);
  if (onlyCompetitor) query = query.eq("page_name", onlyCompetitor);

  const { data: competitors, error: cErr } = await query;
  if (cErr) {
    await alertSlackOnError("fetch-competitor-ads", `competitor_pages query: ${cErr.message}`);
    return new Response(JSON.stringify({ error: cErr.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  if (!competitors || competitors.length === 0) {
    return new Response(JSON.stringify({ ok: true, message: "no competitors configured" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const results: CompetitorScrapeResult[] = [];
  for (const c of competitors) {
    const r = await processCompetitor(
      supabase,
      c as CompetitorPage,
      apifyToken,
      actor,
    );
    results.push(r);
    if (r.errors.length > 0) {
      await alertSlackOnError(
        "fetch-competitor-ads",
        `Errors scraping ${c.page_name}`,
        r.errors.join("; "),
        { details: { competitor: c.page_name, errors: r.errors } },
      );
    }
  }

  // Digest goes out regardless of errors so we don't go silent.
  await postSlackDigest(results);

  return new Response(
    JSON.stringify({
      ok: true,
      ran_at: new Date().toISOString(),
      results,
    }, null, 2),
    { headers: { ...corsHeaders, "Content-Type": "application/json" } },
  );
});
