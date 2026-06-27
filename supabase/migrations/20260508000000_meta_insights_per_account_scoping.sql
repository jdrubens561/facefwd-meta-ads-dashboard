-- Backfill: per-account scoping for the AdminAds Meta dashboard.
--
-- Captures schema that was applied directly to the live Supabase project
-- in two earlier sessions but never committed alongside the corresponding
-- code work:
--
--   1. backlog_id bigint on meta_insights_daily — added when URL-derived
--      backlog attribution shipped (commit 2fd6cfcc). Lets each Meta ad_id
--      resolve to ad_backlog.id by parsing ?ad_id=N out of the destination
--      URL during meta-pull, so duplicates from "Duplicate to new ad set"
--      auto-resolve to the original backlog row.
--
--   2. ad_account_id text on meta_insights_daily + per-account scoping in
--      get_ad_performance_signals — added for the multi-tenant dashboard
--      (commit 6711ab55). Closes the gap where a non-founder admin loaded
--      /admin/ads and saw the founder's env-var ad account data. Every
--      dashboard view is now scoped to the connecting user's chosen ad
--      account; NULL ad_account_id passes everything through (preserves
--      cron callers).
--
-- This migration brings new envs (preview branches, fresh dev DBs) to
-- parity with production. Idempotent: column/index ops use IF NOT EXISTS,
-- the RPC + view are rebuilt via DROP/CREATE OR REPLACE. Safe to re-run.

-- ── 1. backlog_id column + index ─────────────────────────────────────────
ALTER TABLE public.meta_insights_daily
  ADD COLUMN IF NOT EXISTS backlog_id bigint;

COMMENT ON COLUMN public.meta_insights_daily.backlog_id IS
  'ad_backlog.id derived during meta-pull by parsing ?ad_id=N from the destination URL. Same key GA4 uses, so duplicates from "Duplicate to new ad set" resolve to the original backlog row without the launched_ad_id mapping that broke for - Copy ads.';

CREATE INDEX IF NOT EXISTS meta_insights_daily_backlog_id_idx
  ON public.meta_insights_daily (backlog_id);

-- ── 2. ad_account_id column + indexes ────────────────────────────────────
ALTER TABLE public.meta_insights_daily
  ADD COLUMN IF NOT EXISTS ad_account_id text;

COMMENT ON COLUMN public.meta_insights_daily.ad_account_id IS
  'Meta ad account this row belongs to (e.g. act_1234567890). NULL on legacy rows pulled before per-account scoping; new pulls stamp it from the resolved creds (founder cron uses the env-var account, user-triggered pulls use the connected user''s account).';

CREATE INDEX IF NOT EXISTS meta_insights_daily_ad_account_id_idx
  ON public.meta_insights_daily (ad_account_id);

CREATE INDEX IF NOT EXISTS meta_insights_daily_ad_account_date_idx
  ON public.meta_insights_daily (ad_account_id, date_start);

-- ── 3. RPC: drop dependent view, drop old 2-arg signature, recreate ──────
-- with backlog_id in the return shape and an optional p_ad_account_id.
-- The view is rebuilt as the same 7-day wrapper for legacy consumers.
DROP VIEW IF EXISTS public.ad_performance_signals;
DROP FUNCTION IF EXISTS public.get_ad_performance_signals(date, date);

CREATE OR REPLACE FUNCTION public.get_ad_performance_signals(
  p_since date,
  p_until date,
  p_ad_account_id text DEFAULT NULL
) RETURNS TABLE (
  ad_id text,
  ad_name text,
  ad_set_id text,
  ad_set_name text,
  campaign_id text,
  campaign_name text,
  backlog_id bigint,
  spend_7d numeric,
  impressions_7d numeric,
  clicks_7d numeric,
  ctr_7d numeric,
  video_p25_7d numeric,
  video_p100_7d numeric,
  hook_retention_7d numeric,
  avg_frequency_7d numeric,
  days_with_data bigint,
  optimization_goal text,
  custom_event_type text,
  result_action_type text,
  results_7d numeric,
  landing_page_views_7d numeric,
  cost_per_result_7d numeric,
  target_ctr_pct numeric,
  target_hook_retention_pct numeric,
  target_frequency_max numeric,
  min_spend_to_judge numeric,
  min_days_to_judge integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  WITH per_day AS (
    SELECT i_1.ad_id, i_1.ad_name, i_1.ad_set_id, i_1.ad_set_name,
       i_1.campaign_id, i_1.campaign_name, i_1.backlog_id, i_1.date_start,
       i_1.spend, i_1.impressions, i_1.clicks,
       i_1.video_p25, i_1.video_p50, i_1.video_p75, i_1.video_p100,
       i_1.frequency, i_1.reach, i_1.inserted_at, i_1.actions,
       i_1.cost_per_action_type, i_1.optimization_goal, i_1.custom_event_type,
       i_1.result_action_type,
       COALESCE(( SELECT sum((a.value ->> 'value'::text)::numeric)
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE i_1.result_action_type IS NOT NULL AND (a.value ->> 'action_type'::text) = i_1.result_action_type
                OR i_1.optimization_goal = 'OFFSITE_CONVERSIONS'::text AND (a.value ->> 'action_type'::text) = 'offsite_conversion.fb_pixel_custom'::text), 0::numeric) AS result_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'landing_page_view'::text
            LIMIT 1), 0::numeric) AS landing_page_views_day
      FROM meta_insights_daily i_1
     WHERE i_1.date_start >= p_since
       AND i_1.date_start <= p_until
       AND (p_ad_account_id IS NULL OR i_1.ad_account_id = p_ad_account_id)
  )
  SELECT i.ad_id,
    max(i.ad_name) AS ad_name,
    i.ad_set_id,
    max(i.ad_set_name) AS ad_set_name,
    i.campaign_id,
    max(i.campaign_name) AS campaign_name,
    max(i.backlog_id) AS backlog_id,
    COALESCE(sum(i.spend), 0::numeric)::numeric(10,2) AS spend_7d,
    COALESCE(sum(i.impressions), 0::numeric) AS impressions_7d,
    COALESCE(sum(i.clicks), 0::numeric) AS clicks_7d,
    CASE
        WHEN COALESCE(sum(i.impressions), 0::numeric) = 0::numeric THEN 0::numeric
        ELSE sum(i.clicks) * 100.0 / sum(i.impressions)
    END AS ctr_7d,
    COALESCE(sum(i.video_p25), 0::numeric) AS video_p25_7d,
    COALESCE(sum(i.video_p100), 0::numeric) AS video_p100_7d,
    CASE
        WHEN COALESCE(sum(i.video_p25), 0::numeric) = 0::numeric THEN 0::numeric
        ELSE sum(i.video_p100) * 100.0 / sum(i.video_p25)
    END AS hook_retention_7d,
    avg(i.frequency) AS avg_frequency_7d,
    count(DISTINCT i.date_start) AS days_with_data,
    (array_agg(i.optimization_goal) FILTER (WHERE i.optimization_goal IS NOT NULL))[1] AS optimization_goal,
    (array_agg(i.custom_event_type) FILTER (WHERE i.custom_event_type IS NOT NULL))[1] AS custom_event_type,
    (array_agg(i.result_action_type) FILTER (WHERE i.result_action_type IS NOT NULL))[1] AS result_action_type,
    COALESCE(sum(i.result_day), 0::numeric) AS results_7d,
    COALESCE(sum(i.landing_page_views_day), 0::numeric) AS landing_page_views_7d,
    CASE
        WHEN COALESCE(sum(i.result_day), 0::numeric) = 0::numeric THEN NULL::numeric
        ELSE (COALESCE(sum(i.spend), 0::numeric) / sum(i.result_day))::numeric(10,2)
    END AS cost_per_result_7d,
    t.target_ctr_pct,
    t.target_hook_retention_pct,
    t.target_frequency_max,
    t.min_spend_to_judge,
    t.min_days_to_judge
   FROM per_day i
     LEFT JOIN ad_targets t ON t.campaign_id = i.campaign_id
  GROUP BY i.ad_id, i.ad_set_id, i.campaign_id, t.target_ctr_pct, t.target_hook_retention_pct, t.target_frequency_max, t.min_spend_to_judge, t.min_days_to_judge;
$$;

COMMENT ON FUNCTION public.get_ad_performance_signals(date, date, text) IS
'Per-ad rollup of meta_insights_daily over a parameterized [p_since, p_until] window, joined with ad_targets thresholds. p_ad_account_id is optional — NULL returns all accounts (preserves cron callers and the legacy view), a value scopes to one connected user''s ad account. Used by the AdminAds dashboard and meta-generate-recommendations.';

-- Recreate the legacy view as the same 7-day wrapper. security_invoker keeps
-- it under the caller's RLS instead of the view owner's, matching the prior
-- migration's intent.
CREATE VIEW public.ad_performance_signals AS
SELECT * FROM public.get_ad_performance_signals(
  (CURRENT_DATE - 7),
  CURRENT_DATE
);

ALTER VIEW public.ad_performance_signals SET (security_invoker = true);

COMMENT ON VIEW public.ad_performance_signals IS
'Last-7-day per-ad performance rollup. Thin wrapper over get_ad_performance_signals(CURRENT_DATE - 7, CURRENT_DATE) for backwards compat with existing consumers. New code that needs a different window or per-account scoping should call the function directly.';
