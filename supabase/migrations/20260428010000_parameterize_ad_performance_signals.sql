-- Replaces the fixed 7-day ad_performance_signals view with a parameterized
-- SQL function the recommendations edge function can call with any window.
-- The view stays in place as a thin wrapper (defaults to last 7 days) so
-- existing consumers — admin Backlog tab signal lookups, the secondary
-- read in meta-generate-recommendations — continue to work unchanged.
--
-- Why: the prior view hardcoded WHERE date_start >= CURRENT_DATE - 7d, so
-- the timeframe selector in the AdminAds Recommendations tab was a no-op.
-- This makes the function honor the requested window all the way through
-- the rules engine, GA4 enrichment, and Claude overview.

DROP VIEW IF EXISTS public.ad_performance_signals;

CREATE OR REPLACE FUNCTION public.get_ad_performance_signals(
  p_since DATE,
  p_until DATE
) RETURNS TABLE (
  ad_id TEXT,
  ad_name TEXT,
  ad_set_id TEXT,
  ad_set_name TEXT,
  campaign_id TEXT,
  campaign_name TEXT,
  spend_7d NUMERIC(10,2),
  impressions_7d NUMERIC,
  clicks_7d NUMERIC,
  ctr_7d NUMERIC,
  video_p25_7d NUMERIC,
  video_p100_7d NUMERIC,
  hook_retention_7d NUMERIC,
  avg_frequency_7d NUMERIC,
  days_with_data BIGINT,
  optimization_goal TEXT,
  custom_event_type TEXT,
  result_action_type TEXT,
  results_7d NUMERIC,
  landing_page_views_7d NUMERIC,
  cost_per_result_7d NUMERIC(10,2),
  target_ctr_pct NUMERIC(5,2),
  target_hook_retention_pct NUMERIC(5,2),
  target_frequency_max NUMERIC(5,2),
  min_spend_to_judge NUMERIC(10,2),
  min_days_to_judge INTEGER
)
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  WITH per_day AS (
    SELECT i_1.ad_id,
       i_1.ad_name,
       i_1.ad_set_id,
       i_1.ad_set_name,
       i_1.campaign_id,
       i_1.campaign_name,
       i_1.date_start,
       i_1.spend,
       i_1.impressions,
       i_1.clicks,
       i_1.video_p25,
       i_1.video_p50,
       i_1.video_p75,
       i_1.video_p100,
       i_1.frequency,
       i_1.reach,
       i_1.inserted_at,
       i_1.actions,
       i_1.cost_per_action_type,
       i_1.optimization_goal,
       i_1.custom_event_type,
       i_1.result_action_type,
       COALESCE(( SELECT sum((a.value ->> 'value'::text)::numeric) AS sum
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE i_1.result_action_type IS NOT NULL AND (a.value ->> 'action_type'::text) = i_1.result_action_type
                OR i_1.optimization_goal = 'OFFSITE_CONVERSIONS'::text AND (a.value ->> 'action_type'::text) = 'offsite_conversion.fb_pixel_custom'::text), 0::numeric) AS result_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric AS "numeric"
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'landing_page_view'::text
            LIMIT 1), 0::numeric) AS landing_page_views_day
      FROM meta_insights_daily i_1
     WHERE i_1.date_start >= p_since
       AND i_1.date_start <= p_until
  )
  SELECT i.ad_id,
    max(i.ad_name) AS ad_name,
    i.ad_set_id,
    max(i.ad_set_name) AS ad_set_name,
    i.campaign_id,
    max(i.campaign_name) AS campaign_name,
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

COMMENT ON FUNCTION public.get_ad_performance_signals(DATE, DATE) IS
'Per-ad rollup of meta_insights_daily over a parameterized [p_since, p_until] window, joined with ad_targets thresholds. Column names retain _7d suffix for backwards compatibility with the view consumers, but values now reflect the requested window. Used by meta-generate-recommendations to analyze any time range, not just the last 7 days.';

-- Re-create the view as a thin wrapper that defaults to the last 7 days.
-- Backwards-compatible for everything that selected from the view directly.
CREATE VIEW public.ad_performance_signals AS
SELECT * FROM public.get_ad_performance_signals(
  (CURRENT_DATE - 7),
  CURRENT_DATE
);

ALTER VIEW public.ad_performance_signals SET (security_invoker = true);

COMMENT ON VIEW public.ad_performance_signals IS
'Last-7-day per-ad performance rollup. Thin wrapper over get_ad_performance_signals(CURRENT_DATE - 7, CURRENT_DATE) for backwards compat with existing consumers. New code that needs a different window should call the function directly.';
