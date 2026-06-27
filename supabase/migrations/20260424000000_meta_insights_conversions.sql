-- Add conversion columns to meta_insights_daily + rebuild
-- ad_performance_signals view with derived conversion metrics
-- (trial_starts / signups / purchases / subscribes / leads +
-- cost-per-result for each).
--
-- This migration was applied live in two steps during the "ads
-- performance dashboard gets conversion metrics" session:
--   1. Add `actions` and `cost_per_action_type` JSONB to
--      meta_insights_daily.
--   2. Rebuild ad_performance_signals view to derive the conversion
--      counts from raw actions, handling both bare Meta action_type
--      names (start_trial, purchase, lead) and the
--      offsite_conversion.fb_pixel_* variants the Insights API
--      actually returns for Standard Events.
-- Captured here as a single file so the migration history is
-- reproducible.

ALTER TABLE public.meta_insights_daily
  ADD COLUMN IF NOT EXISTS actions jsonb,
  ADD COLUMN IF NOT EXISTS cost_per_action_type jsonb;

COMMENT ON COLUMN public.meta_insights_daily.actions IS
  'Raw Meta Insights actions array. Each element: {action_type, value}. Examples: complete_registration (signup), purchase, subscribe, lead, link_click, landing_page_view, video_view, offsite_conversion.fb_pixel_start_trial.';
COMMENT ON COLUMN public.meta_insights_daily.cost_per_action_type IS
  'Raw Meta Insights cost_per_action_type array. Each element: {action_type, value=cost in account currency per action}.';

DROP VIEW IF EXISTS public.ad_performance_signals;

CREATE VIEW public.ad_performance_signals AS
WITH per_day AS (
  SELECT
    i.*,
    COALESCE((
      SELECT SUM((a->>'value')::numeric)
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE a->>'action_type' IN ('offsite_conversion.fb_pixel_start_trial', 'start_trial')
    ), 0) AS trial_starts_day,
    COALESCE((
      SELECT (a->>'value')::numeric
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE a->>'action_type' IN ('complete_registration', 'offsite_conversion.fb_pixel_complete_registration')
      LIMIT 1
    ), 0) AS signups_day,
    COALESCE((
      SELECT (a->>'value')::numeric
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE a->>'action_type' IN ('purchase', 'offsite_conversion.fb_pixel_purchase')
      LIMIT 1
    ), 0) AS purchases_day,
    COALESCE((
      SELECT (a->>'value')::numeric
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE a->>'action_type' IN ('subscribe', 'offsite_conversion.fb_pixel_subscribe')
      LIMIT 1
    ), 0) AS subscribes_day,
    COALESCE((
      SELECT (a->>'value')::numeric
      FROM jsonb_array_elements(COALESCE(i.actions, '[]'::jsonb)) AS a
      WHERE a->>'action_type' IN ('lead', 'offsite_conversion.fb_pixel_lead')
      LIMIT 1
    ), 0) AS leads_day,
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
  COALESCE(sum(i.trial_starts_day), 0)::numeric AS trial_starts_7d,
  COALESCE(sum(i.signups_day), 0)::numeric AS signups_7d,
  COALESCE(sum(i.purchases_day), 0)::numeric AS purchases_7d,
  COALESCE(sum(i.subscribes_day), 0)::numeric AS subscribes_7d,
  COALESCE(sum(i.leads_day), 0)::numeric AS leads_7d,
  COALESCE(sum(i.landing_page_views_day), 0)::numeric AS landing_page_views_7d,
  CASE
    WHEN COALESCE(sum(i.trial_starts_day), 0) = 0 THEN NULL
    ELSE (COALESCE(sum(i.spend), 0) / sum(i.trial_starts_day))::numeric(10, 2)
  END AS cost_per_trial_start_7d,
  CASE
    WHEN COALESCE(sum(i.signups_day), 0) = 0 THEN NULL
    ELSE (COALESCE(sum(i.spend), 0) / sum(i.signups_day))::numeric(10, 2)
  END AS cost_per_signup_7d,
  CASE
    WHEN COALESCE(sum(i.purchases_day), 0) = 0 THEN NULL
    ELSE (COALESCE(sum(i.spend), 0) / sum(i.purchases_day))::numeric(10, 2)
  END AS cost_per_purchase_7d,
  CASE
    WHEN COALESCE(sum(i.subscribes_day), 0) = 0 THEN NULL
    ELSE (COALESCE(sum(i.spend), 0) / sum(i.subscribes_day))::numeric(10, 2)
  END AS cost_per_subscribe_7d,
  CASE
    WHEN COALESCE(sum(i.leads_day), 0) = 0 THEN NULL
    ELSE (COALESCE(sum(i.spend), 0) / sum(i.leads_day))::numeric(10, 2)
  END AS cost_per_lead_7d,
  t.target_ctr_pct,
  t.target_hook_retention_pct,
  t.target_frequency_max,
  t.min_spend_to_judge,
  t.min_days_to_judge
FROM per_day i
LEFT JOIN public.ad_targets t ON t.campaign_id = i.campaign_id
GROUP BY i.ad_id, i.ad_set_id, i.campaign_id, t.target_ctr_pct, t.target_hook_retention_pct, t.target_frequency_max, t.min_spend_to_judge, t.min_days_to_judge;

COMMENT ON VIEW public.ad_performance_signals IS
  '7-day rolling per-ad performance. Aggregates meta_insights_daily with derived conversion metrics (trial_starts / signups / purchases / subscribes / leads + cost-per-result) from the actions JSONB column. Matches both bare action_type names and Meta''s offsite_conversion.fb_pixel_* Standard Event variants. Cost-per-result is NULL when zero results to avoid Infinity in the dashboard.';
