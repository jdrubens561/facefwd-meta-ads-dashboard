-- Meta Ads Dashboard — Phase 1a schema
-- Creates all tables, view, storage bucket, and RLS policies that back the
-- admin-only Meta Ads Dashboard. The dashboard pulls Meta Ads insights daily,
-- runs deterministic rules + Claude to generate recommendations, and lets the
-- admin launch new ads from a backlog.
--
-- All mutations happen via edge functions using the service role. Authenticated
-- admins (profiles.user_type = 'admin') get SELECT access only from the client.
--
-- This migration is idempotent: it can run on a fresh database or on one with
-- partial state from a failed prior run.

-- =============================================================================
-- 1. meta_insights_daily — per-ad-per-day metrics pulled from Meta
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.meta_insights_daily (
  ad_id                 text        NOT NULL,
  ad_name               text,
  ad_set_id             text,
  ad_set_name           text,
  campaign_id           text,
  campaign_name         text,
  date_start            date        NOT NULL,
  spend                 numeric(10,2),
  impressions           bigint,
  clicks                bigint,
  video_p25             bigint,
  video_p50             bigint,
  video_p75             bigint,
  video_p100            bigint,
  frequency             numeric(10,4),
  reach                 bigint,
  inserted_at           timestamptz DEFAULT now(),
  CONSTRAINT meta_insights_daily_ad_date_unique UNIQUE (ad_id, date_start)
);

CREATE INDEX IF NOT EXISTS idx_meta_insights_daily_date_start
  ON public.meta_insights_daily (date_start DESC);

CREATE INDEX IF NOT EXISTS idx_meta_insights_daily_campaign_date
  ON public.meta_insights_daily (campaign_id, date_start DESC);

-- =============================================================================
-- 2. meta_cron_runs — cron completion signal
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.meta_cron_runs (
  job_name              text        NOT NULL,
  run_date              date        NOT NULL,
  started_at            timestamptz NOT NULL DEFAULT now(),
  completed_at          timestamptz,
  row_count             int,
  error_text            text,
  PRIMARY KEY (job_name, run_date)
);

-- =============================================================================
-- 3. meta_actions_log — insert-only audit log of every mutation.
-- No update trigger is installed intentionally — this table is append-only.
-- Every dashboard mutation (pause/activate/launch/dismiss) writes one row here.
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.meta_actions_log (
  id                    bigserial   PRIMARY KEY,
  actor_email           text        NOT NULL,
  action_type           text        NOT NULL,
  ad_id                 text,
  request_payload       jsonb,
  response              jsonb,
  status_code           int,
  ts                    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.meta_actions_log IS
  'Insert-only audit log for Meta Ads dashboard mutations. Do NOT add an update '
  'trigger. Every pause/activate/launch/dismiss appends exactly one row.';

CREATE INDEX IF NOT EXISTS idx_meta_actions_log_action_ts
  ON public.meta_actions_log (action_type, ts DESC);

CREATE INDEX IF NOT EXISTS idx_meta_actions_log_ad_ts
  ON public.meta_actions_log (ad_id, ts DESC)
  WHERE ad_id IS NOT NULL;

-- =============================================================================
-- 4. ad_targets — per-campaign performance targets used by the rules engine
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.ad_targets (
  campaign_id                   text          PRIMARY KEY,
  campaign_name                 text,
  target_ctr_pct                numeric(5,2)  DEFAULT 1.5,
  target_hook_retention_pct     numeric(5,2)  DEFAULT 20,
  target_frequency_max          numeric(5,2)  DEFAULT 3.0,
  min_spend_to_judge            numeric(10,2) DEFAULT 50,
  min_days_to_judge             int           DEFAULT 3,
  notes                         text,
  updated_at                    timestamptz   DEFAULT now()
);

-- =============================================================================
-- 5. ad_recommendations — per-ad-per-day recommendations from rules + Claude
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.ad_recommendations (
  id                    bigserial   PRIMARY KEY,
  ad_id                 text        NOT NULL,
  generated_at          timestamptz NOT NULL DEFAULT now(),
  generated_for_date    date        NOT NULL DEFAULT current_date,
  action                text        NOT NULL CHECK (action IN ('pause','scale','watch','kill','investigate')),
  priority              int         DEFAULT 3,
  rule_signals          jsonb,
  claude_reasoning      text,
  claude_model          text,
  dismissed_at          timestamptz,
  acted_on_at           timestamptz,
  action_taken          text,
  CONSTRAINT ad_recommendations_ad_date_unique UNIQUE (ad_id, generated_for_date)
);

CREATE INDEX IF NOT EXISTS idx_ad_recommendations_date_priority
  ON public.ad_recommendations (generated_for_date DESC, priority);

CREATE INDEX IF NOT EXISTS idx_ad_recommendations_pending_action
  ON public.ad_recommendations (acted_on_at)
  WHERE acted_on_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ad_recommendations_pending_dismiss
  ON public.ad_recommendations (dismissed_at)
  WHERE dismissed_at IS NULL;

-- =============================================================================
-- 6. ad_variant_proposals — Claude-drafted variants for scale-flagged ads
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.ad_variant_proposals (
  id                    bigserial   PRIMARY KEY,
  parent_ad_id          text        NOT NULL,
  generated_at          timestamptz NOT NULL DEFAULT now(),
  angle                 text        NOT NULL,
  proposed_hook         text,
  proposed_body         text,
  proposed_cta          text,
  rationale             text,
  claude_model          text,
  used                  boolean     DEFAULT false,
  used_in_ad_id         text
);

CREATE INDEX IF NOT EXISTS idx_ad_variant_proposals_parent_generated
  ON public.ad_variant_proposals (parent_ad_id, generated_at DESC);

-- =============================================================================
-- 7. ad_backlog — planned ads seeded from Notion / CSV
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.ad_backlog (
  id                    bigserial   PRIMARY KEY,
  external_ref          text        UNIQUE,
  title                 text        NOT NULL,
  brief                 text,
  hook_text             text,
  body_text             text,
  cta_text              text,
  creative_spec         text,
  video_url             text,
  thumbnail_url         text,
  target_audience       text,
  status                text        DEFAULT 'planned' CHECK (status IN ('planned','live','killed')),
  launched_ad_id        text,
  launched_at           timestamptz,
  created_at            timestamptz DEFAULT now(),
  updated_at            timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ad_backlog_status_created
  ON public.ad_backlog (status, created_at DESC);

-- =============================================================================
-- 8. ad_performance_signals — rolling 7-day rollup per ad joined with targets
-- =============================================================================
CREATE OR REPLACE VIEW public.ad_performance_signals AS
SELECT
  i.ad_id,
  MAX(i.ad_name)                                                  AS ad_name,
  i.ad_set_id,
  MAX(i.ad_set_name)                                              AS ad_set_name,
  i.campaign_id,
  MAX(i.campaign_name)                                            AS campaign_name,
  COALESCE(SUM(i.spend), 0)::numeric(10,2)                        AS spend_7d,
  COALESCE(SUM(i.impressions), 0)                                 AS impressions_7d,
  COALESCE(SUM(i.clicks), 0)                                      AS clicks_7d,
  CASE
    WHEN COALESCE(SUM(i.impressions), 0) = 0 THEN 0
    ELSE (SUM(i.clicks) * 100.0 / SUM(i.impressions))
  END                                                             AS ctr_7d,
  COALESCE(SUM(i.video_p25), 0)                                   AS video_p25_7d,
  COALESCE(SUM(i.video_p100), 0)                                  AS video_p100_7d,
  CASE
    WHEN COALESCE(SUM(i.video_p25), 0) = 0 THEN 0
    ELSE (SUM(i.video_p100) * 100.0 / SUM(i.video_p25))
  END                                                             AS hook_retention_7d,
  AVG(i.frequency)                                                AS avg_frequency_7d,
  COUNT(DISTINCT i.date_start)                                    AS days_with_data,
  t.target_ctr_pct,
  t.target_hook_retention_pct,
  t.target_frequency_max,
  t.min_spend_to_judge,
  t.min_days_to_judge
FROM public.meta_insights_daily i
LEFT JOIN public.ad_targets t
  ON t.campaign_id = i.campaign_id
WHERE i.date_start >= current_date - interval '7 days'
GROUP BY
  i.ad_id,
  i.ad_set_id,
  i.campaign_id,
  t.target_ctr_pct,
  t.target_hook_retention_pct,
  t.target_frequency_max,
  t.min_spend_to_judge,
  t.min_days_to_judge;

COMMENT ON VIEW public.ad_performance_signals IS
  'Fixed 7-day rollup per ad joined with ad_targets. One row per ad_id. '
  'ad_name / ad_set_name / campaign_name use MAX() to survive occasional '
  'Meta renames within the window (effectively "most recent alphabetically"). '
  'ctr_7d and hook_retention_7d return 0 when their denominators are 0.';

-- Run the view with caller privileges so it respects RLS on the base tables.
-- Without this, an unprivileged user could bypass admin-only access on
-- meta_insights_daily / ad_targets by querying through the view.
ALTER VIEW public.ad_performance_signals SET (security_invoker = true);

-- =============================================================================
-- 9. Storage bucket: ad-creatives (private, 200 MB limit)
-- Browser does NOT upload directly. The admin-meta-launch-ad edge function
-- signs upload URLs and streams to Meta. Only service_role touches objects.
-- =============================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'ad-creatives',
  'ad-creatives',
  false,
  209715200,
  ARRAY['video/mp4','video/quicktime','video/webm','image/jpeg','image/png','image/webp']
)
ON CONFLICT (id) DO NOTHING;

-- Service-role-only policy on storage.objects for this bucket.
-- No policy is added for authenticated users — the browser never reads or
-- writes this bucket directly.
DROP POLICY IF EXISTS "admin-ad-creatives-service-role" ON storage.objects;
CREATE POLICY "admin-ad-creatives-service-role"
  ON storage.objects
  FOR ALL
  USING (bucket_id = 'ad-creatives' AND auth.role() = 'service_role')
  WITH CHECK (bucket_id = 'ad-creatives' AND auth.role() = 'service_role');

-- =============================================================================
-- 10. RLS — enable on all seven new tables and grant admin SELECT only
-- =============================================================================
ALTER TABLE public.meta_insights_daily   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_cron_runs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_actions_log      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_targets            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_recommendations    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_variant_proposals  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_backlog            ENABLE ROW LEVEL SECURITY;

-- meta_insights_daily
DROP POLICY IF EXISTS "admin_select_meta_insights_daily" ON public.meta_insights_daily;
CREATE POLICY "admin_select_meta_insights_daily"
  ON public.meta_insights_daily FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- meta_cron_runs
DROP POLICY IF EXISTS "admin_select_meta_cron_runs" ON public.meta_cron_runs;
CREATE POLICY "admin_select_meta_cron_runs"
  ON public.meta_cron_runs FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- meta_actions_log
DROP POLICY IF EXISTS "admin_select_meta_actions_log" ON public.meta_actions_log;
CREATE POLICY "admin_select_meta_actions_log"
  ON public.meta_actions_log FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- ad_targets
DROP POLICY IF EXISTS "admin_select_ad_targets" ON public.ad_targets;
CREATE POLICY "admin_select_ad_targets"
  ON public.ad_targets FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- ad_recommendations
DROP POLICY IF EXISTS "admin_select_ad_recommendations" ON public.ad_recommendations;
CREATE POLICY "admin_select_ad_recommendations"
  ON public.ad_recommendations FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- ad_variant_proposals
DROP POLICY IF EXISTS "admin_select_ad_variant_proposals" ON public.ad_variant_proposals;
CREATE POLICY "admin_select_ad_variant_proposals"
  ON public.ad_variant_proposals FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- ad_backlog
DROP POLICY IF EXISTS "admin_select_ad_backlog" ON public.ad_backlog;
CREATE POLICY "admin_select_ad_backlog"
  ON public.ad_backlog FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );
