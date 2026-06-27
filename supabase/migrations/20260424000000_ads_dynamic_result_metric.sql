-- Ads performance — conversion metric pipeline, consolidated.
--
-- 1. Add `actions` + `cost_per_action_type` JSONB to meta_insights_daily.
--    Raw Meta arrays; future-proof so new action_types don't need a re-migrate.
-- 2. Add optimization metadata columns to each insights row:
--    - optimization_goal      (ad set level, denormalized on each pull)
--    - custom_event_type      (ad set's promoted_object.custom_event_type)
--    - result_action_type     (derived by pull fn — the action_type string
--                              that represents "the result" for this ad set)
-- 3. Rebuild ad_performance_signals view with a single dynamic result
--    metric (result_action_type + results_7d + cost_per_result_7d) that
--    mirrors Ads Manager's "Results" column. No more fixed 5-metric stack.

ALTER TABLE public.meta_insights_daily
  ADD COLUMN IF NOT EXISTS actions jsonb,
  ADD COLUMN IF NOT EXISTS cost_per_action_type jsonb,
  ADD COLUMN IF NOT EXISTS optimization_goal text,
  ADD COLUMN IF NOT EXISTS custom_event_type text,
  ADD COLUMN IF NOT EXISTS result_action_type text;

COMMENT ON COLUMN public.meta_insights_daily.actions IS
  'Raw Meta Insights actions array. Each element: {action_type, value}.';
COMMENT ON COLUMN public.meta_insights_daily.cost_per_action_type IS
  'Raw Meta Insights cost_per_action_type array. {action_type, value=cost per action}.';
COMMENT ON COLUMN public.meta_insights_daily.optimization_goal IS
  'Ad set optimization_goal at pull time (e.g. OFFSITE_CONVERSIONS, LINK_CLICKS, LEAD_GENERATION). Denormalized from /adsets endpoint on each insights pull; source of truth remains Meta.';
COMMENT ON COLUMN public.meta_insights_daily.custom_event_type IS
  'Ad set promoted_object.custom_event_type (e.g. START_TRIAL, PURCHASE, COMPLETE_REGISTRATION, LEAD) when optimization_goal is OFFSITE_CONVERSIONS. NULL for non-conversion goals.';
COMMENT ON COLUMN public.meta_insights_daily.result_action_type IS
  'Derived action_type string representing "the result" for this ad. For OFFSITE_CONVERSIONS: offsite_conversion.fb_pixel_<event>. For LINK_CLICKS: link_click. For LANDING_PAGE_VIEWS: landing_page_view. For LEAD_GENERATION: lead. NULL when unmappable.';

DROP VIEW IF EXISTS public.ad_performance_signals;

CREATE VIEW public.ad_performance_signals AS
WITH per_day AS (
  SELECT
    i.*,
    COALESCE((
      SELECT SUM((a->>'value')::numeric)
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE i.result_action_type IS NOT NULL
        AND a->>'action_type' = i.result_action_type
    ), 0) AS result_day,
    COALESCE((
      SELECT (a->>'value')::numeric
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE a->>'action_type' = 'landing_page_view'
      LIMIT 1
    ), 0) AS landing_page_views_day
  FROM public.meta_insights_daily i
  WHERE i.date_start >= (CURRENT_DATE - '7 days'::interval)
)
SELECT
  i.ad_id,
  max(i.ad_name) AS ad_name,
  i.ad_set_id,
  max(i.ad_set_name) AS ad_set_name,
  i.campaign_id,
  max(i.campaign_name) AS campaign_name,
  (COALESCE(sum(i.spend), 0::numeric))::numeric(10, 2) AS spend_7d,
  COALESCE(sum(i.impressions), 0::numeric) AS impressions_7d,
  COALESCE(sum(i.clicks), 0::numeric) AS clicks_7d,
  CASE
    WHEN COALESCE(sum(i.impressions), 0::numeric) = 0::numeric THEN 0::numeric
    ELSE (sum(i.clicks) * 100.0 / sum(i.impressions))
  END AS ctr_7d,
  COALESCE(sum(i.video_p25), 0::numeric) AS video_p25_7d,
  COALESCE(sum(i.video_p100), 0::numeric) AS video_p100_7d,
  CASE
    WHEN COALESCE(sum(i.video_p25), 0::numeric) = 0::numeric THEN 0::numeric
    ELSE (sum(i.video_p100) * 100.0 / sum(i.video_p25))
  END AS hook_retention_7d,
  avg(i.frequency) AS avg_frequency_7d,
  count(DISTINCT i.date_start) AS days_with_data,
  (array_agg(i.optimization_goal) FILTER (WHERE i.optimization_goal IS NOT NULL))[1] AS optimization_goal,
  (array_agg(i.custom_event_type) FILTER (WHERE i.custom_event_type IS NOT NULL))[1] AS custom_event_type,
  (array_agg(i.result_action_type) FILTER (WHERE i.result_action_type IS NOT NULL))[1] AS result_action_type,
  COALESCE(sum(i.result_day), 0)::numeric AS results_7d,
  COALESCE(sum(i.landing_page_views_day), 0)::numeric AS landing_page_views_7d,
  CASE
    WHEN COALESCE(sum(i.result_day), 0) = 0 THEN NULL
    ELSE (COALESCE(sum(i.spend), 0) / sum(i.result_day))::numeric(10, 2)
  END AS cost_per_result_7d,
  t.target_ctr_pct,
  t.target_hook_retention_pct,
  t.target_frequency_max,
  t.min_spend_to_judge,
  t.min_days_to_judge
FROM per_day i
LEFT JOIN public.ad_targets t ON t.campaign_id = i.campaign_id
GROUP BY i.ad_id, i.ad_set_id, i.campaign_id, t.target_ctr_pct, t.target_hook_retention_pct, t.target_frequency_max, t.min_spend_to_judge, t.min_days_to_judge;

COMMENT ON VIEW public.ad_performance_signals IS
  '7-day rolling per-ad performance. result_action_type is stamped per-row by the pull fn based on ad set optimization_goal + promoted_object.custom_event_type. results_7d / cost_per_result_7d aggregate that specific action_type from the actions JSONB. One dynamic conversion metric matching Ads Manager''s "Results" column.';
