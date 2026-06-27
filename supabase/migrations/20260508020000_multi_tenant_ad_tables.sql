-- Multi-tenant scoping for ad_backlog, ad_recommendations, ad_variant_proposals.
--
-- Why: as of 20260508000000_meta_insights_per_account_scoping.sql, the
-- Performance dashboard scopes per-user via meta_insights_daily.ad_account_id.
-- The Backlog tab and recommendations / variants surfaces are still single-
-- tenant — every studio user signed into /ads sees the founder's full ad
-- content roadmap. This migration adds per-row ownership so RLS can scope
-- those surfaces too.
--
-- Design:
--   - ad_backlog rows are user-authored, so the frontend stamps user_id at
--     insert time (AdminAds.tsx mutations).
--   - ad_recommendations / ad_variant_proposals are derived from a Meta ad,
--     so a BEFORE INSERT trigger derives user_id from the ad's connected
--     ad account (meta_insights_daily.ad_account_id → meta_ads_integrations
--     .user_id). Existing edge functions (meta-generate-recommendations,
--     admin-ads-generate-variations) need no code change — null user_id on
--     insert auto-fills.
--   - All existing rows attribute to jonathan@facefwd.ai
--     (1256ee53-ae7b-4615-b7a0-1658edf3aa6e). Confirmed via
--     auth.users + profiles.user_type='admin' lookup; the 53/195/48 rows are
--     founder-team content from the pre-multi-tenant period.
--   - RLS keeps the existing admin (profiles.user_type='admin') and
--     operator (admin_ads_allowed_emails via is_admin_ads_operator()) full-
--     access policies. Adds owner_* policies that allow auth.uid() = user_id
--     so studio users see and mutate only their own rows.

-- ── 1. user_id columns ──────────────────────────────────────────────────
ALTER TABLE public.ad_backlog
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.ad_recommendations
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.ad_variant_proposals
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ad_backlog_user_id_idx
  ON public.ad_backlog (user_id);
CREATE INDEX IF NOT EXISTS ad_recommendations_user_id_idx
  ON public.ad_recommendations (user_id);
CREATE INDEX IF NOT EXISTS ad_variant_proposals_user_id_idx
  ON public.ad_variant_proposals (user_id);

-- ── 2. Backfill: founder owns everything pre-multi-tenant ───────────────
UPDATE public.ad_backlog
   SET user_id = '1256ee53-ae7b-4615-b7a0-1658edf3aa6e'
 WHERE user_id IS NULL;

UPDATE public.ad_recommendations
   SET user_id = '1256ee53-ae7b-4615-b7a0-1658edf3aa6e'
 WHERE user_id IS NULL;

UPDATE public.ad_variant_proposals
   SET user_id = '1256ee53-ae7b-4615-b7a0-1658edf3aa6e'
 WHERE user_id IS NULL;

-- ── 3. derive_ad_owner_user_id helper + BEFORE INSERT trigger ───────────
-- Maps a Meta ad_id to the user who connected the ad account it lives in.
-- SECURITY DEFINER so the trigger can read meta_ads_integrations regardless
-- of the calling role's RLS view.
CREATE OR REPLACE FUNCTION public.derive_ad_owner_user_id(p_ad_id text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT mai.user_id
    FROM public.meta_insights_daily mid
    JOIN public.meta_ads_integrations mai
      ON mai.ad_account_id = mid.ad_account_id
     AND mai.is_primary = true
     AND mai.is_active = true
   WHERE mid.ad_id = p_ad_id
     AND mid.ad_account_id IS NOT NULL
   ORDER BY mid.date_start DESC
   LIMIT 1;
$$;

COMMENT ON FUNCTION public.derive_ad_owner_user_id(text) IS
'Resolves a Meta ad_id to the connecting user_id by joining meta_insights_daily.ad_account_id → meta_ads_integrations. Returns NULL when no connection match exists (e.g., founder env-var pulls before any user connected). Callers fall back to a default owner.';

CREATE OR REPLACE FUNCTION public.trg_derive_ad_owner_user_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid;
  v_ad_id text;
  v_default_user_id uuid;
BEGIN
  -- Caller-provided wins. Skip derivation entirely.
  IF NEW.user_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- ad_recommendations uses ad_id; ad_variant_proposals uses parent_ad_id.
  IF TG_TABLE_NAME = 'ad_recommendations' THEN
    v_ad_id := NEW.ad_id;
  ELSIF TG_TABLE_NAME = 'ad_variant_proposals' THEN
    v_ad_id := NEW.parent_ad_id;
  END IF;

  IF v_ad_id IS NOT NULL THEN
    v_user_id := public.derive_ad_owner_user_id(v_ad_id);
  END IF;

  -- Fallback: first admin user. Resilient to founder identity changes; only
  -- fires when derivation can't tie the row to a connected user (e.g., legacy
  -- env-var ad pulls or generation against ads with no insights yet).
  IF v_user_id IS NULL THEN
    SELECT id INTO v_default_user_id
      FROM public.profiles
     WHERE user_type = 'admin'
     ORDER BY created_at ASC
     LIMIT 1;
    v_user_id := v_default_user_id;
  END IF;

  NEW.user_id := v_user_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ad_recommendations_user_id_derive ON public.ad_recommendations;
CREATE TRIGGER ad_recommendations_user_id_derive
BEFORE INSERT ON public.ad_recommendations
FOR EACH ROW EXECUTE FUNCTION public.trg_derive_ad_owner_user_id();

DROP TRIGGER IF EXISTS ad_variant_proposals_user_id_derive ON public.ad_variant_proposals;
CREATE TRIGGER ad_variant_proposals_user_id_derive
BEFORE INSERT ON public.ad_variant_proposals
FOR EACH ROW EXECUTE FUNCTION public.trg_derive_ad_owner_user_id();

-- ── 4. NOT NULL after backfill + trigger guarantee ──────────────────────
ALTER TABLE public.ad_backlog            ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE public.ad_recommendations    ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE public.ad_variant_proposals  ALTER COLUMN user_id SET NOT NULL;

-- ── 5. owner_* RLS policies ─────────────────────────────────────────────
-- Existing admin_* and operator_* policies stay (founder + team see all).
-- These add per-user scoping so studio subscribers see only their own rows.

-- ad_backlog: full CRUD for the row owner.
DROP POLICY IF EXISTS owner_select_ad_backlog ON public.ad_backlog;
CREATE POLICY owner_select_ad_backlog ON public.ad_backlog
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS owner_insert_ad_backlog ON public.ad_backlog;
CREATE POLICY owner_insert_ad_backlog ON public.ad_backlog
  FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS owner_update_ad_backlog ON public.ad_backlog;
CREATE POLICY owner_update_ad_backlog ON public.ad_backlog
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS owner_delete_ad_backlog ON public.ad_backlog;
CREATE POLICY owner_delete_ad_backlog ON public.ad_backlog
  FOR DELETE USING (auth.uid() = user_id);

-- ad_recommendations: read-only for owners. Inserts come from the
-- meta-generate-recommendations cron (service role, bypasses RLS).
DROP POLICY IF EXISTS owner_select_ad_recommendations ON public.ad_recommendations;
CREATE POLICY owner_select_ad_recommendations ON public.ad_recommendations
  FOR SELECT USING (auth.uid() = user_id);

-- ad_variant_proposals: read + update (the "Add to backlog" mutation flips
-- used = true). Inserts come from edge functions (service role).
DROP POLICY IF EXISTS owner_select_ad_variant_proposals ON public.ad_variant_proposals;
CREATE POLICY owner_select_ad_variant_proposals ON public.ad_variant_proposals
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS owner_update_ad_variant_proposals ON public.ad_variant_proposals;
CREATE POLICY owner_update_ad_variant_proposals ON public.ad_variant_proposals
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
