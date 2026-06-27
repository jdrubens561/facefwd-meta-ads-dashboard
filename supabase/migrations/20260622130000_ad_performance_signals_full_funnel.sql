-- Full-funnel AdminAds dashboard + correct custom-event StartTrial counting.
--
-- FaceFwd fires StartTrial as a CUSTOM pixel event, so it lands in
-- offsite_conversion.fb_pixel_custom (the standard fb_pixel_start_trial fires 0).
-- (1) Map each ad's result by custom_event_type → the action_type it ACTUALLY
--     fires as (START_TRIAL→fb_pixel_custom, PURCHASE→fb_pixel_purchase, ...).
--     This restores the correct StartTrial count (the prior migration forced the
--     standard event → 0) while keeping the Purchase campaign honest (it no
--     longer counts those same custom events as purchases).
-- (2) Add explicit per-stage funnel counts for the new per-ad FunnelCell:
--     view_content_7d, start_trial_7d, lead_7d, purchase_7d (LPV already exists).
-- Return type changes (4 new cols), so drop the dependent legacy view + the
-- function first, recreate both, restore grants.
DROP VIEW IF EXISTS public.ad_performance_signals;
DROP FUNCTION IF EXISTS public.get_ad_performance_signals(date, date, text);

CREATE FUNCTION public.get_ad_performance_signals(p_since date, p_until date, p_ad_account_id text DEFAULT NULL::text)
 RETURNS TABLE(ad_id text, ad_name text, ad_set_id text, ad_set_name text, campaign_id text, campaign_name text, backlog_id bigint, spend_7d numeric, impressions_7d numeric, clicks_7d numeric, ctr_7d numeric, video_p25_7d numeric, video_p100_7d numeric, hook_retention_7d numeric, avg_frequency_7d numeric, days_with_data bigint, optimization_goal text, custom_event_type text, result_action_type text, results_7d numeric, landing_page_views_7d numeric, cost_per_result_7d numeric, target_ctr_pct numeric, target_hook_retention_pct numeric, target_frequency_max numeric, min_spend_to_judge numeric, min_days_to_judge integer, view_content_7d numeric, start_trial_7d numeric, lead_7d numeric, purchase_7d numeric)
 LANGUAGE sql
 STABLE
AS $function$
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
             WHERE (a.value ->> 'action_type'::text) = COALESCE(
                 CASE i_1.custom_event_type
                   WHEN 'START_TRIAL' THEN 'offsite_conversion.fb_pixel_custom'
                   WHEN 'PURCHASE' THEN 'offsite_conversion.fb_pixel_purchase'
                   WHEN 'LEAD' THEN 'offsite_conversion.fb_pixel_lead'
                   WHEN 'COMPLETE_REGISTRATION' THEN 'offsite_conversion.fb_pixel_complete_registration'
                   WHEN 'SUBSCRIBE' THEN 'offsite_conversion.fb_pixel_subscribe'
                   WHEN 'INITIATE_CHECKOUT' THEN 'offsite_conversion.fb_pixel_initiate_checkout'
                   WHEN 'VIEW_CONTENT' THEN 'offsite_conversion.fb_pixel_view_content'
                   ELSE NULL
                 END,
                 i_1.result_action_type,
                 CASE WHEN i_1.optimization_goal = 'OFFSITE_CONVERSIONS'::text THEN 'offsite_conversion.fb_pixel_custom'::text ELSE NULL END
               )), 0::numeric) AS result_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'landing_page_view'::text
            LIMIT 1), 0::numeric) AS landing_page_views_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'view_content'::text
            LIMIT 1), 0::numeric) AS view_content_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'offsite_conversion.fb_pixel_custom'::text
            LIMIT 1), 0::numeric) AS start_trial_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'offsite_conversion.fb_pixel_lead'::text
            LIMIT 1), 0::numeric) AS lead_day,
       COALESCE(( SELECT (a.value ->> 'value'::text)::numeric
              FROM jsonb_array_elements(COALESCE(i_1.actions, '[]'::jsonb)) a(value)
             WHERE (a.value ->> 'action_type'::text) = 'offsite_conversion.fb_pixel_purchase'::text
            LIMIT 1), 0::numeric) AS purchase_day
      FROM meta_insights_daily i_1
     WHERE i_1.date_start >= p_since
       AND i_1.date_start <= p_until
       AND (p_ad_account_id IS NULL OR i_1.ad_account_id = p_ad_account_id)
  )
  SELECT i.ad_id, max(i.ad_name) AS ad_name, i.ad_set_id, max(i.ad_set_name) AS ad_set_name,
    i.campaign_id, max(i.campaign_name) AS campaign_name, max(i.backlog_id) AS backlog_id,
    COALESCE(sum(i.spend), 0::numeric)::numeric(10,2) AS spend_7d,
    COALESCE(sum(i.impressions), 0::numeric) AS impressions_7d,
    COALESCE(sum(i.clicks), 0::numeric) AS clicks_7d,
    CASE WHEN COALESCE(sum(i.impressions), 0::numeric) = 0::numeric THEN 0::numeric ELSE sum(i.clicks) * 100.0 / sum(i.impressions) END AS ctr_7d,
    COALESCE(sum(i.video_p25), 0::numeric) AS video_p25_7d,
    COALESCE(sum(i.video_p100), 0::numeric) AS video_p100_7d,
    CASE WHEN COALESCE(sum(i.video_p25), 0::numeric) = 0::numeric THEN 0::numeric ELSE sum(i.video_p100) * 100.0 / sum(i.video_p25) END AS hook_retention_7d,
    avg(i.frequency) AS avg_frequency_7d, count(DISTINCT i.date_start) AS days_with_data,
    (array_agg(i.optimization_goal) FILTER (WHERE i.optimization_goal IS NOT NULL))[1] AS optimization_goal,
    (array_agg(i.custom_event_type) FILTER (WHERE i.custom_event_type IS NOT NULL))[1] AS custom_event_type,
    (array_agg(i.result_action_type) FILTER (WHERE i.result_action_type IS NOT NULL))[1] AS result_action_type,
    COALESCE(sum(i.result_day), 0::numeric) AS results_7d,
    COALESCE(sum(i.landing_page_views_day), 0::numeric) AS landing_page_views_7d,
    CASE WHEN COALESCE(sum(i.result_day), 0::numeric) = 0::numeric THEN NULL::numeric ELSE (COALESCE(sum(i.spend), 0::numeric) / sum(i.result_day))::numeric(10,2) END AS cost_per_result_7d,
    t.target_ctr_pct, t.target_hook_retention_pct, t.target_frequency_max,
    t.min_spend_to_judge, t.min_days_to_judge,
    COALESCE(sum(i.view_content_day), 0::numeric) AS view_content_7d,
    COALESCE(sum(i.start_trial_day), 0::numeric) AS start_trial_7d,
    COALESCE(sum(i.lead_day), 0::numeric) AS lead_7d,
    COALESCE(sum(i.purchase_day), 0::numeric) AS purchase_7d
   FROM per_day i
     LEFT JOIN ad_targets t ON t.campaign_id = i.campaign_id
  GROUP BY i.ad_id, i.ad_set_id, i.campaign_id, t.target_ctr_pct, t.target_hook_retention_pct, t.target_frequency_max, t.min_spend_to_judge, t.min_days_to_judge;
$function$;

GRANT EXECUTE ON FUNCTION public.get_ad_performance_signals(date, date, text) TO PUBLIC, anon, authenticated, service_role;

CREATE VIEW public.ad_performance_signals AS
  SELECT * FROM public.get_ad_performance_signals((CURRENT_DATE - 7), CURRENT_DATE);

GRANT SELECT ON public.ad_performance_signals TO anon, authenticated, service_role;
