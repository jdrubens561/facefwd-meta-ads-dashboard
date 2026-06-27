// meta-pull-insights — Phase 1c of the FaceFWD Meta Ads Dashboard.
//
// Pulls per-ad-per-day Meta Ads insights, upserts into public.meta_insights_daily,
// seeds public.ad_targets with any newly seen campaigns, and records completion
// in public.meta_cron_runs.
//
// Auth: x-cron-secret (cron path) OR Bearer JWT of a profiles.user_type='admin' user.
//
// ad_targets seeding (spec step 6): we use supabase-js (build a campaign set while
// iterating pages, then upsert with ignoreDuplicates) rather than raw INSERT...SELECT,
// since supabase-js doesn't expose arbitrary SQL exec and we don't want a dedicated RPC.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createMetaClient, MetaApiError, MetaUsageCeilingReached } from "../_shared/meta_client.ts";
import { resolveMetaCredentials } from "../_shared/meta-credentials.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name, x-cron-secret",
};

type DateRange = "today" | "yesterday" | "last_7_days" | "last_30_days" | "last_90_days" | "maximum";
const VALID_RANGES: DateRange[] = ["today", "yesterday", "last_7_days", "last_30_days", "last_90_days", "maximum"];

interface RequestBody {
  date_range?: DateRange;
  force_refresh?: boolean;
  // Custom range. When both are present and valid YYYY-MM-DD, they override
  // date_range and are passed as Meta's time_range {since, until}. until is
  // inclusive; Meta treats the range as [since, until].
  since?: string;
  until?: string;
}
interface MetaActionValue { action_type?: string; value?: string | number; }
interface InsightRow {
  ad_id?: string; ad_name?: string; adset_id?: string; adset_name?: string;
  campaign_id?: string; campaign_name?: string; date_start?: string; date_stop?: string;
  spend?: string | number; impressions?: string | number; clicks?: string | number;
  frequency?: string | number; reach?: string | number;
  video_p25_watched_actions?: MetaActionValue[]; video_p50_watched_actions?: MetaActionValue[];
  video_p75_watched_actions?: MetaActionValue[]; video_p100_watched_actions?: MetaActionValue[];
  // Conversion events + cost-per-event. Meta returns these as arrays of
  // {action_type, value}. Examples: complete_registration (signup),
  // purchase, subscribe, lead, landing_page_view, link_click, video_view.
  // We store both raw so the view layer can derive any cost-per-X without
  // re-pulling from Meta.
  actions?: MetaActionValue[];
  cost_per_action_type?: MetaActionValue[];
}

interface AdSetMeta {
  optimization_goal: string | null;
  custom_event_type: string | null;
  result_action_type: string | null;
}

// Map Meta's ad-set optimization_goal + promoted_object.custom_event_type
// (+ optional custom_conversion.id) to the concrete action_type string
// Insights API uses for "the result". This is what Ads Manager's "Results"
// column counts. Precedence:
//   1. custom_conversion.id set → offsite_conversion.custom.<id>
//      (ad set optimizes against a Meta Custom Conversion rule)
//   2. Standard custom_event_type → offsite_conversion.fb_pixel_<lowercase>
//      (pixel fires as fbq('track', '<StandardEvent>'))
//   3. optimization_goal for non-conversion goals (link clicks, LPVs, etc.)
function deriveResultActionType(
  optimizationGoal: string | null,
  customEventType: string | null,
  customConversionId: string | null = null,
): string | null {
  if (!optimizationGoal) return null;
  if (optimizationGoal === "OFFSITE_CONVERSIONS") {
    if (customConversionId) {
      return `offsite_conversion.custom.${customConversionId}`;
    }
    if (customEventType) {
      return `offsite_conversion.fb_pixel_${customEventType.toLowerCase()}`;
    }
    return null;
  }
  switch (optimizationGoal) {
    case "LINK_CLICKS":
      return "link_click";
    case "LANDING_PAGE_VIEWS":
      return "landing_page_view";
    case "LEAD_GENERATION":
      return "lead";
    case "THRUPLAY":
      // Best approximation — Meta doesn't surface a dedicated thruplay
      // action_type in most accounts. Videoview is the closest rollup.
      return "video_view";
    default:
      return null;
  }
}

// Walks Meta's creative shape to find the destination URL. Different creative
// types put the link in different nested fields; this checks each known
// location and returns the first present one.
function extractDestinationUrl(creative: unknown): string | null {
  if (!creative || typeof creative !== "object") return null;
  // deno-lint-ignore no-explicit-any
  const c = creative as any;
  const candidates: unknown[] = [
    c?.object_story_spec?.video_data?.call_to_action?.value?.link,
    c?.object_story_spec?.link_data?.link,
    c?.object_story_spec?.template_data?.link,
    c?.asset_feed_spec?.link_urls?.[0]?.website_url,
    c?.url_tags && c?.object_story_spec?.video_data?.link_url
      ? c.object_story_spec.video_data.link_url
      : null,
  ];
  for (const v of candidates) {
    if (typeof v === "string" && v.startsWith("http")) return v;
  }
  return null;
}

// Parses the backlog id from a destination URL's `?ad_id=N` query param.
// Same key GA4 uses for landing-page attribution — keeping both data sources
// on the same key means duplicates from "Duplicate to new ad set" auto-resolve.
function parseBacklogIdFromUrl(url: string | null): number | null {
  if (!url) return null;
  try {
    // Tolerate the historic `?utm_x=y?ad_id=5` malformed URLs by normalising:
    // collapse any second `?` into `&` so URLSearchParams sees both params.
    const idx = url.indexOf("?");
    let normalised = url;
    if (idx >= 0) {
      const head = url.slice(0, idx + 1);
      const tail = url.slice(idx + 1).replace(/\?/g, "&");
      normalised = head + tail;
    }
    const u = new URL(normalised);
    const raw = u.searchParams.get("ad_id");
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

const JOB_NAME = "meta-pull-insights";
const LOG = "[meta-pull-insights]";
const BATCH_SIZE = 100;
// How long a meta_ad_url_cache row is trusted before re-fetching the URL
// from Meta. 24h is a reasonable balance: ad URLs rarely change, but if you
// edit one in Meta UI we want to pick that up within a day's pull cadence.
const URL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const INSIGHTS_FIELDS = [
  "ad_id", "ad_name", "adset_id", "adset_name", "campaign_id", "campaign_name",
  "date_start", "date_stop", "spend", "impressions", "clicks", "frequency", "reach",
  "video_p25_watched_actions", "video_p50_watched_actions",
  "video_p75_watched_actions", "video_p100_watched_actions",
  // Conversion data — drives signups/purchases/subscribes/leads columns
  // in ad_performance_signals view + Claude analysis payload.
  "actions", "cost_per_action_type",
].join(",");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
const truncate = (s: string, max = 2000) => (s.length <= max ? s : s.slice(0, max));

// Parse Meta's stringy numbers defensively. Returns null for unusable values
// so the DB stores NULL rather than 0 when Meta actually omits a field.
function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Video percentiles arrive as [{action_type: "video_view", value: "412"}].
// Prefer the video_view entry, fall back to the first entry with a value.
// Return null when Meta didn't supply the array (no data) so the dashboard can
// distinguish "no video plays recorded" from a genuine zero-views ad.
function extractVideoPct(arr: MetaActionValue[] | undefined): number | null {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const chosen = arr.find((a) => a?.action_type === "video_view") ?? arr.find((a) => a?.value !== undefined);
  if (!chosen || chosen.value === undefined || chosen.value === null) return null;
  const n = Number(chosen.value);
  return Number.isFinite(n) ? n : null;
}

// Yesterday as YYYY-MM-DD in America/New_York.
function yesterdayET(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  const d = parts.find((p) => p.type === "day")!.value;
  const dt = new Date(`${y}-${m}-${d}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

// Map our internal range names to Meta's date_preset vocabulary.
// Meta uses abbreviated forms (last_7d, not last_7_days).
const RANGE_TO_META_PRESET: Record<Exclude<DateRange, "yesterday">, string> = {
  today: "today",
  last_7_days: "last_7d",
  last_30_days: "last_30d",
  last_90_days: "last_90d",
  maximum: "maximum",
};

function dateRangeToParams(range: DateRange): { date_preset?: string; time_range?: string } {
  if (range === "yesterday") {
    const y = yesterdayET();
    return { time_range: JSON.stringify({ since: y, until: y }) };
  }
  return { date_preset: RANGE_TO_META_PRESET[range] };
}

// YYYY-MM-DD validator. Parses strictly and rejects impossible dates (e.g.
// "2026-02-30") by round-tripping through Date.
function isValidIsoDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

// Returns { ok: true, userId } on success (userId = null for cron path,
// admin user uuid for JWT path) or a Response on rejection. Callers pass
// userId to resolveMetaCredentials so an admin's connected ad account is
// preferred over the env-var fallback.
async function authenticate(
  req: Request,
  supabase: SupabaseClient,
): Promise<Response | { ok: true; userId: string | null }> {
  const cronSecret = Deno.env.get("CRON_SECRET");
  const cronHeader = req.headers.get("x-cron-secret");
  if (cronSecret && cronHeader && cronHeader === cronSecret) {
    console.log(`${LOG} auth: cron path`);
    return { ok: true, userId: null };
  }
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const jwt = authHeader.slice(7).trim();
    if (jwt) {
      const { data: userData, error: uErr } = await supabase.auth.getUser(jwt);
      if (!uErr && userData?.user?.id) {
        const { data: profile, error: pErr } = await supabase
          .from("profiles").select("user_type").eq("id", userData.user.id).maybeSingle();
        if (!pErr && profile?.user_type === "admin") {
          console.log(`${LOG} auth: admin user=${userData.user.id}`);
          return { ok: true, userId: userData.user.id };
        }
      }
    }
  }
  console.warn(`${LOG} auth: rejected`);
  return json(401, { success: false, error: "unauthorized" });
}

// Resolves a Meta ad_id to its corresponding ad_backlog.id by reading the
// destination URL's ?ad_id=N param. Caches results in meta_ad_url_cache so
// repeat pulls don't refetch the URL from Meta. Returns null if the URL
// can't be fetched / parsed — the row is then surfaced as orphaned in admin.
async function resolveBacklogId(
  supabase: SupabaseClient,
  // deno-lint-ignore no-explicit-any
  meta: any,
  metaAdId: string,
  runCache: Map<string, number | null>,
): Promise<number | null> {
  // Per-run in-memory cache: many insights rows share the same ad_id across
  // dates, so one Meta API call serves them all in this invocation.
  if (runCache.has(metaAdId)) {
    return runCache.get(metaAdId) ?? null;
  }

  // Sidecar persistent cache.
  const { data: cached } = await supabase
    .from("meta_ad_url_cache")
    .select("backlog_id, fetched_at")
    .eq("meta_ad_id", metaAdId)
    .maybeSingle();

  if (cached?.fetched_at) {
    const age = Date.now() - new Date(cached.fetched_at).getTime();
    if (age < URL_CACHE_TTL_MS) {
      const id = cached.backlog_id ?? null;
      runCache.set(metaAdId, id);
      return id;
    }
  }

  // Cache miss / stale → fetch from Meta.
  let destinationUrl: string | null = null;
  try {
    const data = await meta.get<{ creative?: unknown }>(
      `/${metaAdId}`,
      { fields: "creative{object_story_spec,asset_feed_spec,url_tags}" },
    );
    destinationUrl = extractDestinationUrl(data?.creative);
  } catch (err) {
    console.warn(
      `${LOG} resolveBacklogId: creative fetch failed for ${metaAdId}:`,
      err instanceof Error ? err.message : err,
    );
  }

  const backlogId = parseBacklogIdFromUrl(destinationUrl);

  // Verify the parsed id exists. NULL out if it points at a deleted/invalid row.
  let verifiedId: number | null = null;
  if (backlogId != null) {
    const { data: row } = await supabase
      .from("ad_backlog")
      .select("id")
      .eq("id", backlogId)
      .maybeSingle();
    verifiedId = row?.id ?? null;
  }

  await supabase.from("meta_ad_url_cache").upsert(
    {
      meta_ad_id: metaAdId,
      destination_url: destinationUrl,
      backlog_id: verifiedId,
      fetched_at: new Date().toISOString(),
    },
    { onConflict: "meta_ad_id" },
  );

  runCache.set(metaAdId, verifiedId);
  return verifiedId;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "method_not_allowed" });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // 1. Auth
  const authResult = await authenticate(req, supabase);
  if (authResult instanceof Response) return authResult;
  const authedUserId = authResult.userId;

  // 2. Body
  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }
  const dateRange: DateRange = VALID_RANGES.includes(body.date_range as DateRange)
    ? (body.date_range as DateRange) : "last_7_days";
  const forceRefresh = body.force_refresh === true;
  const runDate = new Date().toISOString().slice(0, 10);

  // Custom range validation. If either side is provided, both must be valid
  // and until >= since. A valid pair overrides the preset.
  let customRange: { since: string; until: string } | null = null;
  if (body.since !== undefined || body.until !== undefined) {
    if (!isValidIsoDate(body.since) || !isValidIsoDate(body.until)) {
      return json(400, { success: false, error: "invalid_custom_range: since/until must be YYYY-MM-DD" });
    }
    if (body.since > body.until) {
      return json(400, { success: false, error: "invalid_custom_range: until must be >= since" });
    }
    customRange = { since: body.since, until: body.until };
  }

  console.log(`${LOG} start run_date=${runDate} range=${customRange ? `custom[${customRange.since}..${customRange.until}]` : dateRange} force=${forceRefresh}`);

  // 3. Idempotency + lightweight concurrency guard on meta_cron_runs.
  //
  // Three possible states for today's row:
  //   (a) not present → fresh run, proceed.
  //   (b) completed_at set → already done today; skip unless force_refresh.
  //   (c) started_at set, completed_at null → either another run is in flight,
  //       or a previous run was killed mid-execution (e.g. edge-function 150s
  //       wall-clock timeout).
  //
  // We differentiate (c) by age of started_at:
  //   - < IN_FLIGHT_MS: assume another run is active, skip to avoid doubling
  //     Meta API usage (TOCTOU race between cron + manual admin trigger).
  //   - >= IN_FLIGHT_MS: assume previous run died. Preserve its diagnostic
  //     trail in error_text before overwriting so we don't lose the breadcrumb.
  const IN_FLIGHT_MS = 10 * 60 * 1000; // 10 minutes
  const { data: existingRun, error: readErr } = await supabase
    .from("meta_cron_runs")
    .select("started_at,completed_at,error_text,row_count")
    .eq("job_name", JOB_NAME).eq("run_date", runDate).maybeSingle();
  if (readErr) {
    console.error(`${LOG} cron_runs read failed:`, readErr);
    return json(500, { success: false, error: `cron_runs_read_failed: ${readErr.message}`, row_count_partial: 0 });
  }
  if (existingRun?.completed_at && !forceRefresh) {
    console.log(`${LOG} already completed today — skipping (${existingRun.completed_at})`);
    return json(200, {
      success: true, job_name: JOB_NAME, run_date: runDate, row_count: 0,
      campaigns_seen: 0, date_range_used: dateRange,
      skipped: true, reason: "already_completed_today",
    });
  }
  if (existingRun?.started_at && !existingRun?.completed_at && !forceRefresh) {
    const ageMs = Date.now() - new Date(existingRun.started_at).getTime();
    if (ageMs < IN_FLIGHT_MS) {
      console.log(`${LOG} another run in flight (started ${Math.round(ageMs / 1000)}s ago) — skipping`);
      return json(200, {
        success: true, job_name: JOB_NAME, run_date: runDate, row_count: 0,
        campaigns_seen: 0, date_range_used: dateRange,
        skipped: true, reason: "concurrent_run_in_progress",
      });
    }
    // Previous run was abandoned. Preserve its trail before we overwrite.
    console.warn(`${LOG} previous run abandoned (${Math.round(ageMs / 1000)}s old, no completion) — taking over`);
  }

  // Preserve abandoned-run diagnostics.
  const carryOverError = existingRun?.started_at && !existingRun?.completed_at
    ? `previous run abandoned (row_count_partial=${existingRun?.row_count ?? 0}${existingRun?.error_text ? `, error=${existingRun.error_text}` : ""}); superseded ${new Date().toISOString()}`
    : null;

  // Start / reset the run row.
  const { error: upsertRunErr } = await supabase.from("meta_cron_runs").upsert(
    {
      job_name: JOB_NAME, run_date: runDate,
      started_at: new Date().toISOString(),
      completed_at: null, row_count: null, error_text: carryOverError,
    },
    { onConflict: "job_name,run_date" },
  );
  if (upsertRunErr) {
    console.error(`${LOG} cron_runs upsert failed:`, upsertRunErr);
    return json(500, { success: false, error: `cron_runs_upsert_failed: ${upsertRunErr.message}`, row_count_partial: 0 });
  }

  async function finishRun(rowCount: number, errorText: string | null): Promise<void> {
    const { error } = await supabase.from("meta_cron_runs").update({
      completed_at: new Date().toISOString(), row_count: rowCount, error_text: errorText,
    }).eq("job_name", JOB_NAME).eq("run_date", runDate);
    if (error) console.error(`${LOG} cron_runs finalize failed:`, error);
    else console.log(`${LOG} cron_runs finalized row_count=${rowCount} error=${errorText ? "yes" : "no"}`);
  }

  // 4. Meta client — prefer the authed admin's connected ad account when
  // present, fall back to env vars (cron path or no connection yet).
  let creds;
  try {
    creds = await resolveMetaCredentials(supabase, authedUserId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} ${msg}`);
    await finishRun(0, truncate(msg));
    return json(500, { success: false, error: msg, row_count_partial: 0 });
  }
  const meta = createMetaClient({
    accessToken: creds.accessToken,
    adAccountId: creds.adAccountId,
  });
  const rangeParams = customRange
    ? { time_range: JSON.stringify(customRange) }
    : dateRangeToParams(dateRange);
  const params: Record<string, string | number | boolean> = {
    level: "ad", time_increment: 1, limit: 100, fields: INSIGHTS_FIELDS,
    // Explicit attribution windows. Without this, insights defaults to the
    // ad account's configured windows, which can differ from Ads Manager's
    // UI display defaults and under-report conversion events. Requesting
    // 7d_click + 1d_view mirrors Meta's default UI attribution and the
    // most common setup across CAPI-enabled pixels.
    action_attribution_windows: JSON.stringify(["7d_click", "1d_view"]),
    ...rangeParams,
  };
  const insightsPath = `/${meta.adAccountId}/insights`;

  // 4b. Pull ad set optimization metadata (cheap — ad-set level, not per-day)
  //     so each insights row can be stamped with the action_type that
  //     represents "the result" for that ad set. Mirrors how Ads Manager
  //     decides which column shows up as "Results" — it reads the ad set's
  //     optimization_goal + promoted_object.custom_event_type and maps to
  //     an action_type, e.g. OFFSITE_CONVERSIONS + START_TRIAL →
  //     offsite_conversion.fb_pixel_start_trial. The view then sums just
  //     that action_type per row.
  const adSetMap = new Map<string, AdSetMeta>();
  try {
    const adsetsPath = `/${meta.adAccountId}/adsets`;
    // Pull custom_conversion + pixel_rule in addition to custom_event_type.
    // Order of truth for the result's action_type:
    //   1. custom_conversion.id → offsite_conversion.custom.<id>
    //      (happens when the ad set optimizes against a Custom Conversion rule)
    //   2. Standard custom_event_type → offsite_conversion.fb_pixel_<lowercase>
    //      (proper Meta Standard Event, e.g. StartTrial / Purchase)
    //   3. Fall back to action-type inferred from optimization_goal for
    //      non-conversion goals (link clicks, landing page views, etc.)
    // Request promoted_object as a flat field — Graph doesn't accept nested
    // {subfield} expansion on it. The returned struct includes custom_event_type,
    // custom_conversion{id,name}, pixel_rule, pixel_id, etc. automatically.
    const adsetsParams: Record<string, string | number | boolean> = {
      fields: "id,optimization_goal,promoted_object",
      limit: 200,
    };
    let adsetCount = 0;
    let loggedShape = false;
    for await (const page of meta.paginate<{
      id?: string;
      optimization_goal?: string;
      promoted_object?: {
        custom_event_type?: string;
        custom_conversion?: { id?: string; name?: string };
        pixel_rule?: unknown;
      };
    }>(adsetsPath, adsetsParams)) {
      for (const s of page) {
        if (!s.id) continue;
        if (!loggedShape) {
          // One-shot log so we can see the actual promoted_object shape
          // (Meta's docs vary by account type; useful for debugging).
          console.log(`${LOG} sample ad set promoted_object:`, JSON.stringify(s.promoted_object ?? null));
          loggedShape = true;
        }
        const goal = s.optimization_goal ?? null;
        const eventType = s.promoted_object?.custom_event_type ?? null;
        const customConvId = s.promoted_object?.custom_conversion?.id ?? null;
        adSetMap.set(s.id, {
          optimization_goal: goal,
          custom_event_type: eventType,
          result_action_type: deriveResultActionType(goal, eventType, customConvId),
        });
        adsetCount++;
      }
    }
    console.log(`${LOG} ad set metadata pulled: ${adsetCount} ad sets`);
  } catch (err) {
    // Non-fatal: insights pull still succeeds even if ad-set metadata
    // fails. result_action_type just stays NULL for this run, which the
    // view handles (results_7d = 0 for those rows).
    console.warn(`${LOG} ad set metadata pull failed (non-fatal):`, err instanceof Error ? err.message : err);
  }

  // 5. Paginate + upsert
  let totalFetched = 0;
  let totalUpserted = 0;
  const campaignMap = new Map<string, string | null>(); // campaign_id -> latest name seen
  // Per-run cache of (Meta ad_id → ad_backlog.id) so we resolve each unique
  // ad_id at most once per pull, even if it appears on many dates.
  const backlogIdCache = new Map<string, number | null>();

  try {
    let pageIndex = 0;
    for await (const page of meta.paginate<InsightRow>(insightsPath, params)) {
      pageIndex += 1;
      totalFetched += page.length;
      console.log(`${LOG} page ${pageIndex} fetched=${page.length} total=${totalFetched}`);
      if (page.length === 0) continue;

      // Resolve backlog_id for each unique ad_id in this page before building
      // the upsert batch. Done sequentially to keep Meta API throughput sane —
      // most pages have only 1-15 unique ad_ids and the cache hits skip the
      // Meta call entirely on subsequent pages.
      const uniqueAdIds = Array.from(new Set(
        page.map((r) => r.ad_id).filter((x): x is string => Boolean(x)),
      ));
      for (const adId of uniqueAdIds) {
        if (!backlogIdCache.has(adId)) {
          await resolveBacklogId(supabase, meta, adId, backlogIdCache);
        }
      }

      const batch = [];
      for (const row of page) {
        if (!row.ad_id || !row.date_start) {
          console.warn(`${LOG} skipping row missing ad_id/date_start`);
          continue;
        }
        if (row.campaign_id) {
          campaignMap.set(row.campaign_id, row.campaign_name ?? campaignMap.get(row.campaign_id) ?? null);
        }
        batch.push({
          // Per-tenant scoping. Stamp the ad account id this row was pulled
          // from so the dashboard can filter by the connected user's account
          // (vs surfacing every tenant's data via a single shared query).
          ad_account_id: meta.adAccountId,
          ad_id: row.ad_id,
          ad_name: row.ad_name ?? null,
          ad_set_id: row.adset_id ?? null,
          ad_set_name: row.adset_name ?? null,
          campaign_id: row.campaign_id ?? null,
          campaign_name: row.campaign_name ?? null,
          date_start: String(row.date_start).slice(0, 10),
          spend: toNum(row.spend),
          impressions: toNum(row.impressions),
          clicks: toNum(row.clicks),
          video_p25: extractVideoPct(row.video_p25_watched_actions),
          video_p50: extractVideoPct(row.video_p50_watched_actions),
          video_p75: extractVideoPct(row.video_p75_watched_actions),
          video_p100: extractVideoPct(row.video_p100_watched_actions),
          frequency: toNum(row.frequency),
          reach: toNum(row.reach),
          // Store conversion arrays as-is. Null when Meta didn't send them
          // (rare; only on first-day / zero-delivery ads). jsonb_array_elements
          // in the view handles both null and [] safely.
          actions: Array.isArray(row.actions) ? row.actions : null,
          cost_per_action_type: Array.isArray(row.cost_per_action_type) ? row.cost_per_action_type : null,
          // Stamp ad set optimization metadata on every insights row so the
          // view can compute results_7d without a second join. Pull fn picked
          // these up once in step 4b; insights rows for ad sets we failed to
          // fetch (or new ad sets since the last pull) get nulls — view
          // handles that gracefully (results = 0).
          optimization_goal: row.adset_id ? adSetMap.get(row.adset_id)?.optimization_goal ?? null : null,
          custom_event_type: row.adset_id ? adSetMap.get(row.adset_id)?.custom_event_type ?? null : null,
          result_action_type: row.adset_id ? adSetMap.get(row.adset_id)?.result_action_type ?? null : null,
          // Per-row attribution to ad_backlog. Same key GA4 already uses
          // (URL ?ad_id=N), so duplicates from "Duplicate to new ad set"
          // automatically map to the original backlog row.
          backlog_id: backlogIdCache.get(row.ad_id) ?? null,
        });
      }

      // Upsert in BATCH_SIZE chunks. One failing chunk doesn't abort the run.
      for (let i = 0; i < batch.length; i += BATCH_SIZE) {
        const chunk = batch.slice(i, i + BATCH_SIZE);
        const { error, count } = await supabase
          .from("meta_insights_daily")
          .upsert(chunk, { onConflict: "ad_id,date_start", count: "exact" });
        if (error) {
          console.error(`${LOG} batch upsert failed page=${pageIndex} chunk=${i}:`, error.message);
          continue;
        }
        // Prefer exact count from PostgREST; fall back to chunk length if the
        // count header is missing (rare, but log so we notice if it becomes common).
        let upserted: number;
        if (count === null || count === undefined) {
          console.warn(`${LOG} PostgREST count missing page=${pageIndex} chunk=${i} — assuming chunk.length=${chunk.length}`);
          upserted = chunk.length;
        } else {
          upserted = count;
        }
        totalUpserted += upserted;
        console.log(`${LOG} batch ok page=${pageIndex} rows=${chunk.length} upserted=${upserted}`);
      }
    }
    console.log(`${LOG} pagination done pages=${pageIndex} fetched=${totalFetched} upserted=${totalUpserted}`);
  } catch (err) {
    if (err instanceof MetaUsageCeilingReached) {
      const snap = err.snapshot;
      const msg = `paused at usage ceiling: cc=${snap.callCountPct} cpu=${snap.totalCpuTimePct} tot=${snap.totalTimePct}`;
      console.warn(`${LOG} ${msg}`);
      await finishRun(totalUpserted, truncate(msg));
      return json(200, {
        success: true, job_name: JOB_NAME, run_date: runDate,
        row_count: totalUpserted, campaigns_seen: campaignMap.size,
        date_range_used: dateRange, skipped: true, reason: "usage_ceiling",
        usage: { ...snap, observedAt: snap.observedAt.toISOString() },
      });
    }
    if (err instanceof MetaApiError) {
      const label = err.isTransient ? "transient" : "fatal";
      const msg = `meta_api_${label}: ${err.message}`;
      console.error(`${LOG} ${msg} (status=${err.status} code=${err.metaCode}/${err.metaSubcode})`);
      if (!err.isTransient) {
        console.error(`${LOG} NON-TRANSIENT META ERROR — token or permissions broken; will not auto-recover`);
      }
      await finishRun(totalUpserted, truncate(msg));
      const fbtraceId = err.body && typeof err.body === "object" && "error" in (err.body as object)
        ? (err.body as { error?: { fbtrace_id?: string } }).error?.fbtrace_id : undefined;
      return json(500, { success: false, error: msg, fbtrace_id: fbtraceId, row_count_partial: totalUpserted });
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} unexpected error during fetch:`, msg);
    await finishRun(totalUpserted, truncate(`unexpected: ${msg}`));
    return json(500, { success: false, error: `unexpected: ${msg}`, row_count_partial: totalUpserted });
  }

  // 6. Seed ad_targets for campaigns seen this run.
  // JS-side path: ignoreDuplicates preserves existing rows' configured target_* values.
  try {
    const campaignRows = Array.from(campaignMap.entries())
      .filter(([id]) => !!id)
      .map(([campaign_id, campaign_name]) => ({ campaign_id, campaign_name }));
    if (campaignRows.length === 0) {
      console.log(`${LOG} seed: no campaigns seen — skipping`);
    } else {
      let seeded = 0;
      for (let i = 0; i < campaignRows.length; i += BATCH_SIZE) {
        const chunk = campaignRows.slice(i, i + BATCH_SIZE);
        const { error, count } = await supabase
          .from("ad_targets")
          .upsert(chunk, { onConflict: "campaign_id", ignoreDuplicates: true, count: "exact" });
        if (error) {
          console.error(`${LOG} seed chunk ${i} failed:`, error.message);
          continue;
        }
        seeded += count ?? 0;
      }
      console.log(`${LOG} seed: ad_targets processed=${campaignRows.length} newly_inserted≈${seeded}`);
    }
  } catch (seedErr) {
    // Non-fatal — insights already succeeded.
    console.error(`${LOG} seed: unexpected error (non-fatal):`, seedErr);
  }

  // 7. Mark cron row complete + respond.
  await finishRun(totalUpserted, null);
  const rawUsage = meta.getUsage();
  const usage = rawUsage ? { ...rawUsage, observedAt: rawUsage.observedAt.toISOString() } : null;
  console.log(`${LOG} SUCCESS fetched=${totalFetched} upserted=${totalUpserted} campaigns=${campaignMap.size}`);
  return json(200, {
    success: true, job_name: JOB_NAME, run_date: runDate,
    row_count: totalUpserted, campaigns_seen: campaignMap.size,
    date_range_used: dateRange, usage,
  });
});
