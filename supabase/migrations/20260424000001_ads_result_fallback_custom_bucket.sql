-- Ads Manager's "Results" column for a StartTrial/Purchase/Subscribe/etc.
-- optimized ad set pulls from Meta's full attribution pipeline. The Insights
-- API, however, has a quirk: when AEM (iOS 14.5+ Aggregated Event Measurement)
-- hasn't been updated with the optimization event in its priority list, iOS
-- attributions get bucketed as offsite_conversion.fb_pixel_custom in the API
-- even though Events Manager shows the event correctly as its Standard Event
-- name. End result: Ads Manager UI shows 1 "Start Trial", our API pull shows
-- 1 offsite_conversion.fb_pixel_custom, and our view's result_day computed
-- zero because it only matched offsite_conversion.fb_pixel_start_trial.
--
-- This migration rebuilds the view's per_day CTE so result_day counts BOTH:
--   1. The primary action_type the pull fn derived (e.g., fb_pixel_start_trial)
--   2. offsite_conversion.fb_pixel_custom for OFFSITE_CONVERSIONS ad sets
-- Still only sums once per action row (single OR in the WHERE clause), so no
-- double counting of the same entry. If the user has multiple distinct custom
-- events firing on OFFSITE_CONVERSIONS ads at the same time, this could over-
-- attribute — acceptable tradeoff during the signal-test phase; fix is to
-- update AEM priority so the Standard Event flows through cleanly.

DROP VIEW IF EXISTS public.ad_performance_signals;

CREATE VIEW public.ad_performance_signals AS
WITH per_day AS (
  SELECT
    i.*,
    COALESCE((
      SELECT SUM((a->>'value')::numeric)
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE (
        (i.result_action_type IS NOT NULL AND a->>'action_type' = i.result_action_type)
        OR
        (i.optimization_goal = 'OFFSITE_CONVERSIONS'
         AND a->>'action_type' = 'offsite_conversion.fb_pixel_custom')
      )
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
  '7-day rolling per-ad performance. result_action_type is stamped per-row by the pull fn based on ad set optimization_goal + promoted_object.custom_event_type. results_7d aggregates that specific action_type from the actions JSONB — plus a fallback to offsite_conversion.fb_pixel_custom for OFFSITE_CONVERSIONS ad sets, since AEM on iOS can bucket Standard Events there. Matches Ads Manager''s Results column; fix underlying AEM priority list to drop the fallback dependency.';
