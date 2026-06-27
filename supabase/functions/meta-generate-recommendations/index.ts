// meta-generate-recommendations — Phase 2a of the FaceFWD Meta Ads Dashboard.
//
// Reads ad_performance_signals, applies a deterministic rules engine, calls
// Claude once for non-watch flagged ads, writes to ad_recommendations and
// ad_variant_proposals. Idempotent per UTC day via meta_cron_runs.
//
// Auth: x-cron-secret (cron) OR Bearer JWT of a profiles.user_type='admin' user.
// Claude failures are non-fatal: rules-only recs are still written.
// Rows with admin dismissed_at/acted_on_at for today are preserved on re-run.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name, x-cron-secret",
};

const JOB_NAME = "meta-generate-recommendations";
const LOG = "[meta-gen-recs]";
const UPSERT_BATCH_SIZE = 50;
const IN_FLIGHT_MS = 10 * 60 * 1000;
const INSIGHTS_JOB_NAME = "meta-pull-insights";
const CLAUDE_MODEL = "claude-opus-4-7";
const CLAUDE_MAX_TOKENS = 4096;
// Note: claude-opus-4-7 deprecates the `temperature` parameter (the newer
// reasoning-sampling model uses its own internal control). We omit it entirely.
// If you swap to an older model (claude-sonnet-*, claude-opus-3-*), add temperature
// back in the request body — 0.3 was the previous default for reasoning consistency.
// Cap the number of ads sent to Claude in one call. Beyond this many, we
// slice the flagged set and call in chunks. Protects against token-count
// blowup (prompt size and response size both scale with ad count).
const CLAUDE_MAX_ADS_PER_CALL = 40;
// Max characters for ad_name in the Claude payload. Meta lets ad names be
// very long; we only need enough for the strategist to identify the ad.
const MAX_AD_NAME_CHARS = 200;
const DEFAULT_MIN_SPEND = 50;
const DEFAULT_MIN_DAYS = 3;
const NEXT_RETRY_S = 600;

// Rule thresholds. Extracted so future calibration is one place to edit.
const RULE_THRESHOLDS = {
  KILL_RATIO: 0.3,
  PAUSE_RATIO: 0.5,
  SCALE_CTR_RATIO: 1.2,
  SCALE_HOOK_RATIO: 1.3,
} as const;

const ACTION_PRIORITY: Record<string, number> = {
  kill: 1, pause: 2, scale: 2, investigate: 3, watch: 4,
};

const SYSTEM_PROMPT = `You are an expert Meta ads strategist reviewing performance for FaceFWD AI, a product that creates AI video avatars from a single selfie. Target audience: professionals (coaches, financial advisors, course creators, real estate agents) who want professional video content without filming. Pro tier is $49/mo with a 6-video or 7-day free trial. Target signup CPA: under $20. Target paid-conversion LTV floor: $147 (3 months).

Below is a set of ads flagged by a rules engine. Actions can be: "kill", "pause", "scale", "investigate", or "watch". "watch" means the ad is showing an early signal (good or bad) but hasn't accumulated enough spend or days for a confident call — reason about what the early numbers *suggest* and what to do when more data arrives. Don't recommend killing/scaling a watch ad; instead say what threshold would change the call.

Each ad includes the ad set's optimization goal plus one dynamic result metric:
- optimization_goal: what Meta is optimizing the ad set for (e.g., OFFSITE_CONVERSIONS, LINK_CLICKS, LEAD_GENERATION)
- custom_event_type: when optimization_goal=OFFSITE_CONVERSIONS, the specific event (e.g., START_TRIAL, PURCHASE, COMPLETE_REGISTRATION, LEAD)
- results_7d: count of that specific event attributed to this ad in the last 7 days — THE conversion number that matters
- cost_per_result_7d: 7d spend / 7d results. NULL when 0 results.
- landing_page_views_7d: post-click proof the LP loaded (sanity check; not a conversion on its own)

Each ad ALSO includes GA4 landing-page behavior for the same 7-day window — this is what the user actually did AFTER clicking. These fields are prefixed ga4_:
- ga4_sessions / ga4_users: independent count of landing-page arrivals (should roughly track Meta's link_clicks; large gaps mean tracking drift or wasted clicks)
- ga4_avg_engagement_seconds: average time actively engaged on the page per session. Under 10s = they bounced on the hero. 15-30s = they scanned. 45s+ = they read and considered.
- ga4_bounce_rate: share of sessions that disengaged without meaningful interaction (0..1). > 0.7 = hero isn't earning the scroll.
- ga4_scroll_events: total scroll-depth events fired (25/50/75/100% markers). Reaching deeper sections is a buying signal.
- ga4_cta_clicks: clicks on Start / See-pricing buttons on the landing page. The strongest pre-conversion signal — they tried to sign up.
- ga4_views: profession_landing_viewed events (sanity check vs pageviews). NULL means the ad landed somewhere we don't instrument — don't read into absence.

Use GA4 to diagnose WHERE an ad is failing. If Meta shows clicks + landing_page_views but ga4_avg_engagement_seconds is 3-8 seconds and ga4_cta_clicks = 0, the hook attracted the wrong audience OR the landing page fails the promise of the ad. If ga4_cta_clicks > 0 but results_7d = 0, the friction is inside the signup flow (auth/Stripe), not the ad or the page. High ga4_engagement + ga4_cta_clicks + zero results is the admin's cue to fix the funnel, not the creative.

Conversion data is the STRONGEST signal. When results_7d > 0 and cost_per_result_7d is within target ($20 for FaceFWD's current trial-optimized campaign), the ad is working even if CTR/hook ret look soft — scale. When an ad has $50+ spend and zero results, it's broken even if CTR is fine — but use GA4 to tell the admin WHERE it's broken (hook, page, or funnel). If results_7d is null or zero AND spend is under the judgment threshold, fall back to CTR/hook ret + ga4_cta_clicks + ga4_avg_engagement_seconds as proxies. Landing_page_views without results means the hook pulls clicks but the LP/offer isn't closing — GA4 tells you if they scrolled and tapped the CTA (funnel is broken) or left in <10s (page failed). Refer to results by the event name from custom_event_type (e.g., "$14 per trial start" not "$14 per result") so the admin understands what's being counted.

For EACH ad, provide:

1. reasoning (2-3 sentences): Why this action makes sense given the specific metrics. Lead with conversion data when present ("3 signups at $14 CPA — working"), fall back to CTR/hook ret/frequency only when conversion data is absent. Reference actual numbers. For "watch" ads, acknowledge the data is limited and state the decision rule (e.g., "if signups stay above 1 per $20 spend, scale; if zero signups past $50, kill").

2. For ads flagged "scale" ONLY, also provide 3 variant proposals. Each:
   - angle: short label (e.g. "curiosity hook", "pain-point direct")
   - proposed_hook: first 3 seconds of video script
   - proposed_body: main ad copy, 80-150 words
   - proposed_cta: button text, max 4 words
   - rationale: why this angle could outperform

Return ONLY valid JSON matching this schema (no markdown fences):
{
  "recommendations": [
    {
      "ad_id": "string",
      "reasoning": "string",
      "variants": [ { "angle": "...", "proposed_hook": "...", "proposed_body": "...", "proposed_cta": "...", "rationale": "..." } ]
    }
  ]
}`;

const OVERVIEW_SYSTEM_PROMPT = `You are an expert Meta ads strategist reviewing account-level performance for FaceFWD AI, a product that creates AI video avatars from a single selfie. Target audience: professionals (coaches, financial advisors, course creators, real estate agents). Pro tier $49/mo with a 6-video or 7-day free trial. Signup CPA target: under $20.

Below is the 7-day performance snapshot for every ad currently in the account. Each ad includes:
- Meta delivery + conversion signals: optimization_goal, custom_event_type (for OFFSITE_CONVERSIONS campaigns), results_7d (count of that specific event), cost_per_result_7d, plus CTR / hook retention / frequency / landing_page_views. The result metric is dynamic per ad set — a StartTrial-optimized ad set reports trial starts, a Purchase-optimized ad set reports purchases, etc.
- GA4 post-click behavior (ga4_* fields): what visitors actually did after landing. ga4_sessions / ga4_avg_engagement_seconds / ga4_bounce_rate / ga4_scroll_events / ga4_cta_clicks. Use these to tell the admin WHERE the funnel is failing: at the hook (bounce), on the page (low engagement, no scroll), at the CTA (scroll but no tap), or inside signup (CTA taps but zero results). When ga4_* fields are absent or zero, note it — ads launched before analytics instrumentation won't have GA4 data.

Write a concise strategic overview (3-5 sentences) that answers:
- What's the overall state of the account this week? Total spend, total results by event type, blended cost-per-result.
- What's working — which creative/angle/campaign is driving the cheapest results or highest volume? Cite specifics by event name (e.g., "trials", "purchases") and note whether GA4 confirms good engagement downstream.
- What's underperforming or concerning — which ads have burned $X with zero results, and WHERE are they failing (hook / page / CTA / signup) based on the GA4 engagement + CTA data?
- What's the single top action the admin should take this week?

Lead with conversion economics over engagement metrics. CTR/hook ret are leading indicators; cost-per-result is the outcome; GA4 engagement + CTA clicks tell you where things are breaking when conversion is absent. Refer to results by the actual event name from custom_event_type ("trial starts at $14 CPA", "purchases at $42 CPA") so the admin knows what's being counted, not generic "results at $X". Cite real ad names, real campaign names, real numbers. Don't hedge; if data is thin, say so and commit to a provisional read. Write in plain prose, no bullet points, no markdown, no JSON. Return ONLY the paragraph.`;

type Action = "kill" | "pause" | "scale" | "investigate" | "watch";

// Date-range presets mirror those accepted by meta-pull-insights so the
// admin UI can pass the same value through both buttons. Custom ranges
// override the preset when both since AND until are valid YYYY-MM-DD.
type DateRange = "today" | "yesterday" | "last_7_days" | "last_30_days" | "last_90_days" | "maximum";

interface RequestBody {
  force_refresh?: boolean;
  min_spend_override?: number;
  // Window the rules engine + Claude analysis runs over. If omitted (and no
  // custom since/until), defaults to last_7_days for backwards compatibility
  // with prior callers and the daily cron.
  date_range?: DateRange;
  since?: string;
  until?: string;
}

interface SignalRow {
  ad_id: string; ad_name: string | null; campaign_id: string | null; campaign_name: string | null;
  spend_7d: unknown; impressions_7d: unknown; clicks_7d: unknown; ctr_7d: unknown;
  // Dynamic result metric — the ad set's optimization_goal +
  // custom_event_type determine what "results_7d" counts. The pull fn
  // maps to a concrete action_type per row; the view aggregates just
  // that action_type. Matches Ads Manager's "Results" column exactly.
  optimization_goal?: string | null;
  custom_event_type?: string | null;
  result_action_type?: string | null;
  results_7d?: unknown;
  cost_per_result_7d?: unknown;
  landing_page_views_7d?: unknown;
  hook_retention_7d: unknown; avg_frequency_7d: unknown; days_with_data: unknown;
  target_ctr_pct: unknown; target_hook_retention_pct: unknown; target_frequency_max: unknown;
  min_spend_to_judge: unknown; min_days_to_judge: unknown;
}

interface FlaggedAd {
  ad_id: string; ad_name: string | null; campaign_name: string | null;
  action: Action; priority: number;
  rule_signals: Record<string, unknown>;
  impressions_7d: number | null; clicks_7d: number | null;
}

interface ClaudeVariant {
  angle: string; proposed_hook: string; proposed_body: string; proposed_cta: string; rationale: string;
}
interface ClaudeRec { ad_id: string; reasoning: string; variants?: ClaudeVariant[]; }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
const truncate = (s: string, max = 2000) => (s.length <= max ? s : s.slice(0, max));

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function authenticate(req: Request, supabase: SupabaseClient): Promise<Response | null> {
  const cronSecret = Deno.env.get("CRON_SECRET");
  const cronHeader = req.headers.get("x-cron-secret");
  if (cronSecret && cronHeader && cronHeader === cronSecret) {
    console.log(`${LOG} auth: cron path`);
    return null;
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
          return null;
        }
      }
    }
  }
  console.warn(`${LOG} auth: rejected`);
  return json(401, { success: false, error: "unauthorized" });
}

// Classify one row. Returns null if no rule fires. Guards divide-by-zero and
// null targets: ratios come out null and rules depending on them simply skip.
function evaluateRow(row: SignalRow, minSpendOverride: number | null): FlaggedAd | null {
  if (!row.campaign_id) return null;

  const spend = toNum(row.spend_7d) ?? 0;
  const ctr = toNum(row.ctr_7d);
  const hook = toNum(row.hook_retention_7d);
  const freq = toNum(row.avg_frequency_7d);
  const days = toNum(row.days_with_data) ?? 0;
  const targetCtr = toNum(row.target_ctr_pct);
  const targetHook = toNum(row.target_hook_retention_pct);
  const targetFreqMax = toNum(row.target_frequency_max);
  const rowMinSpend = toNum(row.min_spend_to_judge);
  const minDays = toNum(row.min_days_to_judge) ?? DEFAULT_MIN_DAYS;
  const minSpend = minSpendOverride !== null ? minSpendOverride : (rowMinSpend ?? DEFAULT_MIN_SPEND);

  const ctrRatio = ctr !== null && targetCtr !== null && targetCtr > 0 ? ctr / targetCtr : null;
  const hookRatio = hook !== null && targetHook !== null && targetHook > 0 ? hook / targetHook : null;
  const hasSpend = spend >= minSpend;
  const hasDays = days >= minDays;

  // Rule precedence: first match wins. Thresholds in RULE_THRESHOLDS for calibration.
  const { KILL_RATIO, PAUSE_RATIO, SCALE_CTR_RATIO, SCALE_HOOK_RATIO } = RULE_THRESHOLDS;
  const ruleKill = hasSpend && hasDays &&
    ((ctrRatio !== null && ctrRatio < KILL_RATIO) || (hookRatio !== null && hookRatio < KILL_RATIO));
  const rulePause = hasSpend && hasDays &&
    ((ctrRatio !== null && ctrRatio < PAUSE_RATIO) || (hookRatio !== null && hookRatio < PAUSE_RATIO));
  const ruleScale = hasSpend && ctrRatio !== null && ctrRatio > SCALE_CTR_RATIO &&
    hookRatio !== null && hookRatio > SCALE_HOOK_RATIO &&
    (freq === null || (targetFreqMax !== null && freq < targetFreqMax));
  const ruleInvestigate = targetFreqMax !== null && freq !== null && freq > targetFreqMax;

  let firedRule: Action | null = null;
  if (ruleKill) firedRule = "kill";
  else if (rulePause) firedRule = "pause";
  else if (ruleScale) firedRule = "scale";
  else if (ruleInvestigate) firedRule = "investigate";
  else if (!hasSpend) {
    const wouldKill = (ctrRatio !== null && ctrRatio < KILL_RATIO) || (hookRatio !== null && hookRatio < KILL_RATIO);
    const wouldPause = (ctrRatio !== null && ctrRatio < PAUSE_RATIO) || (hookRatio !== null && hookRatio < PAUSE_RATIO);
    const wouldScale = ctrRatio !== null && ctrRatio > SCALE_CTR_RATIO && hookRatio !== null && hookRatio > SCALE_HOOK_RATIO &&
      (freq === null || (targetFreqMax !== null && freq < targetFreqMax));
    if (wouldKill || wouldPause || wouldScale) firedRule = "watch";
  }
  if (!firedRule) return null;

  return {
    ad_id: row.ad_id,
    ad_name: row.ad_name,
    campaign_name: row.campaign_name,
    action: firedRule,
    priority: ACTION_PRIORITY[firedRule],
    impressions_7d: toNum(row.impressions_7d),
    clicks_7d: toNum(row.clicks_7d),
    rule_signals: {
      spend_7d: spend,
      ctr_7d: ctr,
      target_ctr_pct: targetCtr,
      ctr_ratio: ctrRatio,
      hook_retention_7d: hook,
      target_hook_retention_pct: targetHook,
      hook_ratio: hookRatio,
      avg_frequency_7d: freq,
      target_frequency_max: targetFreqMax,
      days_with_data: days,
      min_spend_used: minSpend,
      fired_rule: firedRule,
      // Conversion metric: dynamic per ad-set optimization goal. Claude
      // sees the optimization_goal and custom_event_type to know what
      // "a result" means for this ad, plus the actual count + CPA.
      optimization_goal: row.optimization_goal ?? null,
      custom_event_type: row.custom_event_type ?? null,
      results_7d: toNum(row.results_7d),
      cost_per_result_7d: toNum(row.cost_per_result_7d),
      landing_page_views_7d: toNum(row.landing_page_views_7d),
    },
  };
}

function stripFences(s: string): string {
  let out = s.trim();
  if (out.startsWith("```")) {
    out = out.replace(/^```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "");
  }
  return out.trim();
}

async function callAnthropic(
  apiKey: string, userContent: string, extraSystem?: string,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const system = extraSystem ? `${SYSTEM_PROMPT}\n\n${extraSystem}` : SYSTEM_PROMPT;
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: CLAUDE_MAX_TOKENS,
        system,
        messages: [{ role: "user", content: userContent }],
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      const msg = `anthropic_http_${resp.status}: ${truncate(errBody, 500)}`;
      console.error(`${LOG} ${msg}`);
      return { ok: false, error: msg };
    }
    const data = await resp.json();
    // Find the first text block — Anthropic may return other block types
    // (thinking, tool_use) before or alongside text in future API versions.
    const blocks = Array.isArray(data?.content) ? data.content : [];
    const textBlock = blocks.find((b: { type?: string; text?: string }) => b?.type === "text");
    const text = (textBlock?.text ?? "").toString();
    if (!text) return { ok: false, error: "anthropic_empty_content" };
    const u = data?.usage;
    if (u) console.log(`${LOG} claude usage input=${u.input_tokens ?? "?"} output=${u.output_tokens ?? "?"} stop=${data.stop_reason ?? "?"}`);
    return { ok: true, text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} anthropic fetch threw: ${msg}`);
    return { ok: false, error: `anthropic_fetch_threw: ${msg}` };
  }
}

// ---------- GA4 enrichment ----------
//
// Claude gets a richer picture when it sees what happened AFTER the click, not
// just Meta's delivery/conversion signals. We pull per-ad landing-page metrics
// from GA4 for the same 7-day window and join onto Meta's ad_id via the
// ad_backlog.launched_ad_id mapping.
//
// Every ad launched through admin-meta-launch-ad has its destination URL
// appended with `?ad_id=<ad_backlog.id>`, and the landing page dimensions on
// pagePathPlusQueryString let us attribute sessions back. Same logic the
// admin dashboard uses (src/hooks/useAdBacklogPerformance.ts) — duplicated
// server-side so Claude doesn't depend on the client having recently queried.

interface GA4Metrics {
  sessions: number;
  users: number;
  pageviews: number;
  avg_engagement_seconds: number;
  bounce_rate: number; // 0..1
  scroll_events: number;
  cta_clicks: number;
  views: number;
}

interface GA4AccumRow {
  sessions: number; users: number; pageviews: number; engSeconds: number;
  engaged: number; scrollEvents: number; ctaClicks: number; views: number;
}

function emptyGA4Accum(): GA4AccumRow {
  return { sessions: 0, users: 0, pageviews: 0, engSeconds: 0, engaged: 0, scrollEvents: 0, ctaClicks: 0, views: 0 };
}

function parseAdIdFromPath(pagePathPlusQueryString: string): number | null {
  try {
    const url = new URL(pagePathPlusQueryString, "https://dummy.local");
    const raw = url.searchParams.get("ad_id");
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

// Resolve the analysis window from the request body. Custom { since, until }
// wins if both are valid YYYY-MM-DD; otherwise the date_range preset is
// translated to a [since, until] pair. Falls back to last_7_days so legacy
// callers (the daily cron) keep their existing behavior.
function resolveWindow(body: RequestBody): { since: string; until: string; label: string } {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  const daysAgo = (n: number): string => {
    const d = new Date(today);
    d.setUTCDate(today.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
  };
  const isValid = (s: string | undefined): s is string =>
    typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

  if (isValid(body.since) && isValid(body.until) && body.since <= body.until) {
    return { since: body.since, until: body.until, label: `custom[${body.since}..${body.until}]` };
  }

  const preset = body.date_range ?? "last_7_days";
  switch (preset) {
    case "today": return { since: todayStr, until: todayStr, label: "today" };
    case "yesterday": { const y = daysAgo(1); return { since: y, until: y, label: "yesterday" }; }
    case "last_7_days": return { since: daysAgo(6), until: todayStr, label: "last_7_days" };
    case "last_30_days": return { since: daysAgo(29), until: todayStr, label: "last_30_days" };
    case "last_90_days": return { since: daysAgo(89), until: todayStr, label: "last_90_days" };
    case "maximum": return { since: daysAgo(425), until: todayStr, label: "maximum" };
    default: return { since: daysAgo(6), until: todayStr, label: "last_7_days" };
  }
}

async function fetchGA4PerBacklogMetrics(
  supabase: SupabaseClient,
  since: string,
  until: string,
): Promise<Map<number, GA4Metrics>> {
  const accum = new Map<number, GA4AccumRow>();

  const [perfResp, eventsResp] = await Promise.all([
    supabase.functions.invoke("ga4-query", { body: { type: "ad_backlog_performance", since, until } }),
    supabase.functions.invoke("ga4-query", { body: { type: "ad_backlog_events", since, until } }),
  ]);

  if (perfResp.error) {
    console.warn(`${LOG} ga4 perf fetch failed (non-fatal): ${perfResp.error.message ?? String(perfResp.error)}`);
  } else {
    const rows = (perfResp.data as { rows?: Array<{ dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> }> } | null)?.rows ?? [];
    for (const row of rows) {
      const path = row.dimensionValues?.[0]?.value ?? "";
      const adId = parseAdIdFromPath(path);
      if (adId == null) continue;
      const cur = accum.get(adId) ?? emptyGA4Accum();
      cur.sessions += Number(row.metricValues?.[0]?.value ?? 0);
      cur.users += Number(row.metricValues?.[1]?.value ?? 0);
      cur.engSeconds += Number(row.metricValues?.[2]?.value ?? 0);
      cur.engaged += Number(row.metricValues?.[3]?.value ?? 0);
      cur.pageviews += Number(row.metricValues?.[4]?.value ?? 0);
      accum.set(adId, cur);
    }
  }

  if (eventsResp.error) {
    console.warn(`${LOG} ga4 events fetch failed (non-fatal): ${eventsResp.error.message ?? String(eventsResp.error)}`);
  } else {
    const rows = (eventsResp.data as { rows?: Array<{ dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> }> } | null)?.rows ?? [];
    for (const row of rows) {
      const path = row.dimensionValues?.[0]?.value ?? "";
      const eventName = row.dimensionValues?.[1]?.value ?? "";
      const adId = parseAdIdFromPath(path);
      if (adId == null) continue;
      const cur = accum.get(adId) ?? emptyGA4Accum();
      const count = Number(row.metricValues?.[0]?.value ?? 0);
      if (eventName === "profession_landing_scroll_depth") cur.scrollEvents += count;
      else if (eventName === "profession_cta_clicked") cur.ctaClicks += count;
      else if (eventName === "profession_landing_viewed") cur.views += count;
      accum.set(adId, cur);
    }
  }

  const out = new Map<number, GA4Metrics>();
  for (const [adId, v] of accum) {
    out.set(adId, {
      sessions: v.sessions,
      users: v.users,
      pageviews: v.pageviews,
      avg_engagement_seconds: v.sessions > 0 ? v.engSeconds / v.sessions : 0,
      bounce_rate: v.sessions > 0 ? 1 - v.engaged / v.sessions : 0,
      scroll_events: v.scrollEvents,
      cta_clicks: v.ctaClicks,
      views: v.views,
    });
  }
  return out;
}

// meta_ad_id → ad_backlog.id, sourced from meta_ad_url_cache (populated by
// meta-pull-insights from each Meta ad's destination URL ?ad_id=N). Also
// merges in ad_backlog.launched_ad_id as a fallback so we cover both:
//   1. Duplicates from "Duplicate to new ad set" (resolved via URL cache).
//   2. Original launches that haven't been re-pulled since the cache shipped
//      (resolved via launched_ad_id).
async function fetchLaunchedBacklogMap(supabase: SupabaseClient): Promise<Map<string, number>> {
  const map = new Map<string, number>();

  // Primary: URL-derived cache. Covers every Meta ad_id we've pulled insights
  // for, including duplicates. backlog_id may be null for ads with no
  // ?ad_id=N in their URL (legacy creatives, manual ads).
  const { data: cacheRows, error: cacheErr } = await supabase
    .from("meta_ad_url_cache")
    .select("meta_ad_id, backlog_id")
    .not("backlog_id", "is", null);
  if (cacheErr) {
    console.warn(`${LOG} url cache fetch failed (non-fatal): ${cacheErr.message}`);
  } else {
    for (const row of (cacheRows ?? []) as Array<{ meta_ad_id: string; backlog_id: number }>) {
      if (row.meta_ad_id && row.backlog_id != null) map.set(row.meta_ad_id, row.backlog_id);
    }
  }

  // Fallback: launched_ad_id on ad_backlog. Used for ads that haven't been
  // through the new URL-cache path yet (e.g. between deploy and first pull).
  const { data: backlogRows, error: backlogErr } = await supabase
    .from("ad_backlog")
    .select("id, launched_ad_id")
    .not("launched_ad_id", "is", null);
  if (backlogErr) {
    console.warn(`${LOG} backlog map fetch failed (non-fatal): ${backlogErr.message}`);
    return map;
  }
  for (const row of (backlogRows ?? []) as Array<{ id: number; launched_ad_id: string | null }>) {
    if (row.launched_ad_id && !map.has(row.launched_ad_id)) {
      map.set(row.launched_ad_id, row.id);
    }
  }
  return map;
}

// Build a Map<meta_ad_id, GA4Metrics> so the per-ad Claude payload can be
// enriched in a single key lookup. Returns an empty map and logs on failure —
// the analysis pipeline still runs without GA4 data.
async function buildGA4ByMetaAdId(
  supabase: SupabaseClient,
  since: string,
  until: string,
): Promise<Map<string, GA4Metrics>> {
  try {
    const [ga4ByBacklog, backlogByMetaId] = await Promise.all([
      fetchGA4PerBacklogMetrics(supabase, since, until),
      fetchLaunchedBacklogMap(supabase),
    ]);
    const out = new Map<string, GA4Metrics>();
    for (const [metaAdId, backlogId] of backlogByMetaId) {
      const m = ga4ByBacklog.get(backlogId);
      if (m) out.set(metaAdId, m);
    }
    console.log(`${LOG} ga4 enrichment: ${out.size} meta ads matched (${ga4ByBacklog.size} backlog rows w/ ga4, ${backlogByMetaId.size} launched backlog rows)`);
    return out;
  } catch (err) {
    console.warn(`${LOG} ga4 enrichment threw (non-fatal):`, err instanceof Error ? err.message : err);
    return new Map();
  }
}

// Shape GA4 metrics into the ga4_* prefix the prompt describes.
function ga4PayloadFields(m: GA4Metrics | undefined): Record<string, unknown> {
  if (!m) {
    return {
      ga4_sessions: null,
      ga4_users: null,
      ga4_avg_engagement_seconds: null,
      ga4_bounce_rate: null,
      ga4_scroll_events: null,
      ga4_cta_clicks: null,
      ga4_views: null,
    };
  }
  return {
    ga4_sessions: m.sessions,
    ga4_users: m.users,
    ga4_avg_engagement_seconds: Number(m.avg_engagement_seconds.toFixed(1)),
    ga4_bounce_rate: Number(m.bounce_rate.toFixed(3)),
    ga4_scroll_events: m.scroll_events,
    ga4_cta_clicks: m.cta_clicks,
    ga4_views: m.views,
  };
}

function parseClaudeResponse(text: string): ClaudeRec[] | null {
  try {
    const parsed = JSON.parse(stripFences(text));
    if (parsed && Array.isArray(parsed.recommendations)) {
      return (parsed.recommendations as unknown[]).filter(
        (r): r is ClaudeRec =>
          !!r && typeof r === "object" &&
          typeof (r as ClaudeRec).ad_id === "string" &&
          typeof (r as ClaudeRec).reasoning === "string",
      );
    }
    return null;
  } catch {
    return null;
  }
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
  const authFail = await authenticate(req, supabase);
  if (authFail) return authFail;

  // 2. Body
  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }
  const forceRefresh = body.force_refresh === true;
  const minSpendOverride =
    typeof body.min_spend_override === "number" && Number.isFinite(body.min_spend_override)
      ? body.min_spend_override : null;

  // Resolve the analysis window once and use it for both the SQL function
  // call (rules engine + overview) and the GA4 enrichment so the per-ad
  // payload Claude sees is internally consistent.
  const window = resolveWindow(body);

  const runDate = new Date().toISOString().slice(0, 10);
  console.log(`${LOG} start run_date=${runDate} window=${window.label}[${window.since}..${window.until}] force=${forceRefresh} min_spend_override=${minSpendOverride ?? "none"}`);

  // 3. Guard: insights must be complete today (unless force_refresh).
  const { data: insightsRun, error: insightsErr } = await supabase
    .from("meta_cron_runs")
    .select("completed_at")
    .eq("job_name", INSIGHTS_JOB_NAME).eq("run_date", runDate).maybeSingle();
  if (insightsErr) {
    console.error(`${LOG} guard read failed: ${insightsErr.message}`);
    return json(500, { success: false, error: `guard_read_failed: ${insightsErr.message}` });
  }
  if (!insightsRun?.completed_at) {
    if (forceRefresh) {
      console.warn(`${LOG} guard: insights not ready but force_refresh=true — proceeding (data may be stale)`);
    } else {
      console.log(`${LOG} guard: insights not ready — skipping`);
      return json(200, { success: true, skipped: true, reason: "insights_not_ready", next_retry_in_s: NEXT_RETRY_S });
    }
  }

  // 4. Idempotency / concurrency (mirror meta-pull-insights pattern).
  const { data: existingRun, error: readErr } = await supabase
    .from("meta_cron_runs")
    .select("started_at,completed_at,error_text,row_count")
    .eq("job_name", JOB_NAME).eq("run_date", runDate).maybeSingle();
  if (readErr) {
    console.error(`${LOG} cron_runs read failed: ${readErr.message}`);
    return json(500, { success: false, error: `cron_runs_read_failed: ${readErr.message}` });
  }
  if (existingRun?.completed_at && !forceRefresh) {
    console.log(`${LOG} already completed today — skipping`);
    return json(200, { success: true, skipped: true, reason: "already_completed_today" });
  }
  if (existingRun?.started_at && !existingRun?.completed_at && !forceRefresh) {
    const ageMs = Date.now() - new Date(existingRun.started_at).getTime();
    if (ageMs < IN_FLIGHT_MS) {
      console.log(`${LOG} concurrent run in flight (${Math.round(ageMs / 1000)}s) — skipping`);
      return json(200, { success: true, skipped: true, reason: "concurrent_run_in_progress" });
    }
    console.warn(`${LOG} previous run abandoned (${Math.round(ageMs / 1000)}s old) — taking over`);
  }

  const carryOverError = existingRun?.started_at && !existingRun?.completed_at
    ? `previous run abandoned (row_count_partial=${existingRun?.row_count ?? 0}${existingRun?.error_text ? `, error=${existingRun.error_text}` : ""}); superseded ${new Date().toISOString()}`
    : null;

  const { error: upsertRunErr } = await supabase.from("meta_cron_runs").upsert(
    {
      job_name: JOB_NAME, run_date: runDate,
      started_at: new Date().toISOString(),
      completed_at: null, row_count: null, error_text: carryOverError,
    },
    { onConflict: "job_name,run_date" },
  );
  if (upsertRunErr) {
    console.error(`${LOG} cron_runs upsert failed: ${upsertRunErr.message}`);
    return json(500, { success: false, error: `cron_runs_upsert_failed: ${upsertRunErr.message}` });
  }

  async function finishRun(rowCount: number, errorText: string | null): Promise<void> {
    const { error } = await supabase.from("meta_cron_runs").update({
      completed_at: new Date().toISOString(), row_count: rowCount, error_text: errorText,
    }).eq("job_name", JOB_NAME).eq("run_date", runDate);
    if (error) console.error(`${LOG} cron_runs finalize failed: ${error.message}`);
    else console.log(`${LOG} cron_runs finalized row_count=${rowCount} error=${errorText ? "yes" : "no"}`);
  }

  // 5. Rules engine
  let flagged: FlaggedAd[] = [];
  try {
    const { data: signals, error: sigErr } = await supabase
      .rpc("get_ad_performance_signals", { p_since: window.since, p_until: window.until });
    if (sigErr) {
      const msg = `signals_read_failed: ${sigErr.message}`;
      console.error(`${LOG} ${msg}`);
      await finishRun(0, truncate(msg));
      return json(500, { success: false, error: msg });
    }
    const rows = (signals ?? []) as SignalRow[];
    for (const r of rows) {
      const f = evaluateRow(r, minSpendOverride);
      if (f) flagged.push(f);
    }
    const counts: Record<string, number> = {};
    for (const f of flagged) counts[f.action] = (counts[f.action] ?? 0) + 1;
    console.log(`${LOG} rules: scanned=${rows.length} flagged=${flagged.length} breakdown=${JSON.stringify(counts)}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} rules engine threw: ${msg}`);
    await finishRun(0, truncate(`rules_threw: ${msg}`));
    return json(500, { success: false, error: `rules_threw: ${msg}` });
  }

  // 5b. GA4 enrichment — pull per-ad landing-page behavior for the same
  // window the rules engine analyzed so Claude can reason about WHERE in
  // the funnel an ad is failing (hook/page/CTA/signup), not just THAT it's
  // failing. Non-fatal: if GA4 fails, the map is empty and Claude gets nulls.
  const ga4ByMetaAdId = await buildGA4ByMetaAdId(supabase, window.since, window.until);

  // Stamp GA4 into every flagged ad's rule_signals so the persisted
  // ad_recommendations row carries what Claude actually saw. Auditing a
  // recommendation later then shows both Meta + GA4 context.
  for (const f of flagged) {
    Object.assign(f.rule_signals, ga4PayloadFields(ga4ByMetaAdId.get(f.ad_id)));
  }

  // 6. Claude — one batched call for all flagged ads (including watch).
  // Watch ads get reasoning too: Claude explains the early signal and states
  // what threshold would promote the call to kill/pause/scale.
  const claudeEligible = flagged;
  let claudeCalled = false;
  let claudeRecs = new Map<string, ClaudeRec>();
  let claudeErrorText: string | null = null;
  let claudeModelUsed: string | null = null;

  if (claudeEligible.length > 0) {
    const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!anthropicKey) {
      claudeErrorText = "missing_ANTHROPIC_API_KEY";
      console.error(`${LOG} ${claudeErrorText} — writing rules-only recs`);
    } else {
      claudeCalled = true;

      // Chunk: protect against token blowup when hundreds of ads are flagged.
      // Each chunk is its own call; failures in one chunk don't sink the others.
      const chunks: FlaggedAd[][] = [];
      for (let i = 0; i < claudeEligible.length; i += CLAUDE_MAX_ADS_PER_CALL) {
        chunks.push(claudeEligible.slice(i, i + CLAUDE_MAX_ADS_PER_CALL));
      }
      console.log(`${LOG} claude: ${claudeEligible.length} eligible ads → ${chunks.length} chunk(s) of up to ${CLAUDE_MAX_ADS_PER_CALL}`);

      let anyChunkParsed = false;
      const chunkErrors: string[] = [];

      for (let ci = 0; ci < chunks.length; ci += 1) {
        const chunk = chunks[ci];
        const userPayload = chunk.map((f) => {
          const s = f.rule_signals as Record<string, unknown>;
          return {
            ad_id: f.ad_id,
            ad_name: truncate(f.ad_name ?? "", MAX_AD_NAME_CHARS),
            campaign_name: f.campaign_name,
            action: f.action,
            spend_7d: s.spend_7d,
            impressions_7d: f.impressions_7d,
            clicks_7d: f.clicks_7d,
            ctr_7d: s.ctr_7d,
            target_ctr_pct: s.target_ctr_pct,
            hook_retention_7d: s.hook_retention_7d,
            target_hook_retention_pct: s.target_hook_retention_pct,
            avg_frequency_7d: s.avg_frequency_7d,
            target_frequency_max: s.target_frequency_max,
            days_with_data: s.days_with_data,
            // Single dynamic conversion metric based on the ad set's
            // optimization goal. Claude sees the goal + event type so it
            // can refer to "trials at $X" / "purchases at $Y" / etc.
            // using the actual ad-set-chosen metric name.
            optimization_goal: s.optimization_goal,
            custom_event_type: s.custom_event_type,
            results_7d: s.results_7d,
            cost_per_result_7d: s.cost_per_result_7d,
            landing_page_views_7d: s.landing_page_views_7d,
            // GA4 post-click behavior for the same window. Nulls when we
            // don't have a backlog match (e.g. ads launched before the
            // ad_id query-param append shipped). Lets Claude diagnose
            // hook vs page vs CTA vs signup as the failure point.
            ...ga4PayloadFields(ga4ByMetaAdId.get(f.ad_id)),
          };
        });
        const userContent = JSON.stringify(userPayload);
        console.log(`${LOG} claude chunk ${ci + 1}/${chunks.length} ads=${chunk.length} bytes=${userContent.length}`);

        // First attempt + one retry with stricter prompt (fresh prompt, not
        // multi-turn — simpler and cheaper than conversation-threaded correction).
        const attempt1 = await callAnthropic(anthropicKey, userContent);
        let parsed: ClaudeRec[] | null = null;
        let chunkError: string | null = null;
        if (attempt1.ok) {
          parsed = parseClaudeResponse(attempt1.text);
          if (!parsed) {
            console.warn(`${LOG} chunk ${ci + 1} first parse failed — retrying with stricter prompt`);
            const attempt2 = await callAnthropic(
              anthropicKey, userContent,
              "Your last response was not valid JSON. Return ONLY the JSON object with no commentary, no markdown, no explanation.",
            );
            if (attempt2.ok) {
              parsed = parseClaudeResponse(attempt2.text);
              if (!parsed) {
                chunkError = "claude_parse_failed_after_retry";
                console.error(`${LOG} chunk ${ci + 1} ${chunkError}; raw_head=${truncate(attempt2.text, 300)}`);
              }
            } else {
              chunkError = attempt2.error;
            }
          }
        } else {
          chunkError = attempt1.error;
        }

        if (parsed) {
          anyChunkParsed = true;
          for (const r of parsed) claudeRecs.set(r.ad_id, r);
        } else if (chunkError) {
          chunkErrors.push(`chunk${ci + 1}:${chunkError}`);
        }
      }

      if (anyChunkParsed) {
        claudeModelUsed = CLAUDE_MODEL;
        console.log(`${LOG} claude parse ok total_recs=${claudeRecs.size} chunks_ok=${chunks.length - chunkErrors.length}/${chunks.length}`);
      }
      if (chunkErrors.length > 0) {
        claudeErrorText = chunkErrors.join("; ");
        console.warn(`${LOG} claude partial/total failures: ${claudeErrorText}`);
      }
    }
  } else {
    console.log(`${LOG} claude: no flagged ads — skipping per-ad call`);
  }

  // 7. Preserve admin actions: skip ads dismissed/acted-on today.
  const allFlaggedIds = flagged.map((f) => f.ad_id);
  const preserved = new Set<string>();
  if (allFlaggedIds.length > 0) {
    const { data: existing, error: exErr } = await supabase
      .from("ad_recommendations")
      .select("ad_id,dismissed_at,acted_on_at")
      .eq("generated_for_date", runDate)
      .in("ad_id", allFlaggedIds);
    if (exErr) {
      console.warn(`${LOG} preserve read failed (non-fatal): ${exErr.message}`);
    } else if (existing) {
      for (const row of existing as Array<{ ad_id: string; dismissed_at: string | null; acted_on_at: string | null }>) {
        if (row.dismissed_at || row.acted_on_at) preserved.add(row.ad_id);
      }
    }
  }
  if (preserved.size > 0) console.log(`${LOG} preserving ${preserved.size} rows with admin actions`);

  // 8. Upsert ad_recommendations in batches.
  const toUpsert = flagged
    .filter((f) => !preserved.has(f.ad_id))
    .map((f) => {
      const rec = claudeRecs.get(f.ad_id);
      return {
        ad_id: f.ad_id,
        generated_for_date: runDate,
        action: f.action,
        priority: f.priority,
        rule_signals: f.rule_signals,
        claude_reasoning: rec?.reasoning ?? null,
        claude_model: rec ? claudeModelUsed : null,
        dismissed_at: null,
        acted_on_at: null,
        action_taken: null,
      };
    });

  let recsUpserted = 0;
  const upsertErrors: string[] = [];
  for (let i = 0; i < toUpsert.length; i += UPSERT_BATCH_SIZE) {
    const chunk = toUpsert.slice(i, i + UPSERT_BATCH_SIZE);
    const { error, count } = await supabase
      .from("ad_recommendations")
      .upsert(chunk, { onConflict: "ad_id,generated_for_date", count: "exact" });
    if (error) {
      const msg = `rec_upsert_failed chunk=${i}: ${error.message}`;
      console.error(`${LOG} ${msg}`);
      upsertErrors.push(msg);
      continue;
    }
    const n = count ?? chunk.length;
    recsUpserted += n;
    console.log(`${LOG} recs batch ok offset=${i} size=${chunk.length} upserted=${n}`);
  }

  // 9. Insert ad_variant_proposals for scale-flagged ads with variants.
  const variantRows: Array<Record<string, unknown>> = [];
  for (const f of flagged) {
    if (f.action !== "scale" || preserved.has(f.ad_id)) continue;
    const rec = claudeRecs.get(f.ad_id);
    if (!rec?.variants?.length) continue;
    for (const v of rec.variants) {
      if (!v || typeof v.angle !== "string") continue;
      variantRows.push({
        parent_ad_id: f.ad_id,
        angle: v.angle,
        proposed_hook: v.proposed_hook ?? null,
        proposed_body: v.proposed_body ?? null,
        proposed_cta: v.proposed_cta ?? null,
        rationale: v.rationale ?? null,
        claude_model: claudeModelUsed,
        used: false,
      });
    }
  }

  let variantsInserted = 0;
  for (let i = 0; i < variantRows.length; i += UPSERT_BATCH_SIZE) {
    const chunk = variantRows.slice(i, i + UPSERT_BATCH_SIZE);
    const { error, count } = await supabase
      .from("ad_variant_proposals")
      .insert(chunk, { count: "exact" });
    if (error) {
      const msg = `variant_insert_failed chunk=${i}: ${error.message}`;
      console.error(`${LOG} ${msg}`);
      upsertErrors.push(msg);
      continue;
    }
    const n = count ?? chunk.length;
    variantsInserted += n;
    console.log(`${LOG} variants batch ok offset=${i} size=${chunk.length} inserted=${n}`);
  }

  // 10. Account-level overview — one Claude call on the full signals view.
  // Runs even if no ad was flagged by rules; the point is a narrative read
  // of limited data ("here's what's happening, here's the top move").
  let overviewWritten = false;
  let overviewError: string | null = null;
  try {
    const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!anthropicKey) {
      overviewError = "missing_ANTHROPIC_API_KEY";
    } else {
      // Overview Claude analysis — pull all rows from the same window the
      // rules engine ran on so the portfolio summary matches the per-ad
      // recommendations. Pulls from the parameterized function (not the
      // legacy 7-day view) so any window the admin selected is honored.
      const { data: allSignals, error: ovSigErr } = await supabase
        .rpc("get_ad_performance_signals", { p_since: window.since, p_until: window.until });
      if (ovSigErr) {
        overviewError = `signals_read_failed: ${ovSigErr.message}`;
      } else if (!allSignals || allSignals.length === 0) {
        overviewError = "no_signals_rows";
        console.log(`${LOG} overview: signals view empty — skipping`);
      } else {
        // Small payloads only — truncate each ad_name to keep prompt size sane.
        // Strip ad_id after the GA4 join; it's a noisy numeric Claude doesn't need.
        const compact = (allSignals as Array<Record<string, unknown>>).map((r) => {
          const adId = typeof r.ad_id === "string" ? r.ad_id : String(r.ad_id ?? "");
          const { ad_id: _omit, ...rest } = r;
          return {
            ...rest,
            ad_name: typeof r.ad_name === "string" ? truncate(r.ad_name, MAX_AD_NAME_CHARS) : r.ad_name,
            ...ga4PayloadFields(ga4ByMetaAdId.get(adId)),
          };
        });
        const ovUser = JSON.stringify(compact);
        console.log(`${LOG} overview: calling claude rows=${compact.length} bytes=${ovUser.length}`);
        const ovResp = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": anthropicKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: CLAUDE_MODEL,
            max_tokens: 800,
            system: OVERVIEW_SYSTEM_PROMPT,
            messages: [{ role: "user", content: ovUser }],
          }),
        });
        if (!ovResp.ok) {
          const errBody = await ovResp.text().catch(() => "");
          overviewError = `overview_http_${ovResp.status}: ${truncate(errBody, 300)}`;
        } else {
          const ovData = await ovResp.json();
          const blocks = Array.isArray(ovData?.content) ? ovData.content : [];
          const textBlock = blocks.find((b: { type?: string; text?: string }) => b?.type === "text");
          const overviewText = (textBlock?.text ?? "").toString().trim();
          if (!overviewText) {
            overviewError = "overview_empty_content";
          } else {
            const { error: ovUpsertErr } = await supabase
              .from("ad_account_overviews")
              .upsert({
                run_date: runDate,
                overview_text: overviewText,
                claude_model: CLAUDE_MODEL,
                signals_row_count: compact.length,
                generated_at: new Date().toISOString(),
              }, { onConflict: "run_date" });
            if (ovUpsertErr) {
              overviewError = `overview_upsert_failed: ${ovUpsertErr.message}`;
            } else {
              overviewWritten = true;
              console.log(`${LOG} overview: wrote (${overviewText.length} chars)`);
            }
          }
        }
      }
    }
  } catch (err) {
    overviewError = `overview_threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (overviewError) console.warn(`${LOG} overview error (non-fatal): ${overviewError}`);

  // 11. Finalize cron row.
  const finalError = [claudeErrorText, overviewError, ...upsertErrors].filter(Boolean).join(" | ") || null;
  await finishRun(recsUpserted, finalError ? truncate(finalError) : null);

  // 11. Response
  const attemptedWrites = toUpsert.length;
  if (attemptedWrites > 0 && recsUpserted === 0 && upsertErrors.length > 0) {
    return json(500, {
      success: false,
      error: finalError ?? "nothing_upserted",
      partial_success: false,
      recommendations_upserted: 0,
    });
  }
  if (upsertErrors.length > 0 && recsUpserted > 0) {
    return json(200, {
      success: true,
      partial_success: true,
      job_name: JOB_NAME,
      run_date: runDate,
      date_used: runDate,
      flagged_count: flagged.length,
      claude_called: claudeCalled,
      recommendations_upserted: recsUpserted,
      variants_inserted: variantsInserted,
      preserved_admin_actions: preserved.size,
      error: finalError,
    });
  }

  console.log(
    `${LOG} SUCCESS flagged=${flagged.length} upserted=${recsUpserted} variants=${variantsInserted} preserved=${preserved.size} claude_called=${claudeCalled}`,
  );
  return json(200, {
    success: true,
    job_name: JOB_NAME,
    run_date: runDate,
    date_used: runDate,
    flagged_count: flagged.length,
    claude_called: claudeCalled,
    recommendations_upserted: recsUpserted,
    variants_inserted: variantsInserted,
    preserved_admin_actions: preserved.size,
    overview_written: overviewWritten,
    overview_error: overviewError,
    claude_error: claudeErrorText,
  });
});
