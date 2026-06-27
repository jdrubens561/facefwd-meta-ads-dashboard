-- Admin Ads — enable client-side writes for admins.
--
-- The original schema (20260419000000_meta_ads_schema.sql) assumed every
-- mutation would go through an edge function using the service role, so it
-- only installed SELECT policies. In practice the AdminAds page writes
-- directly from the browser (saveBacklog, setSceneImageMutation,
-- deleteBacklog, addVariantToBacklog, discardVariant) and those silently
-- no-op under RLS — Supabase returns 0 rows affected with no error, so
-- the UI shows a success toast while the row is untouched.
--
-- Fix: mirror the existing admin_select_* policies with INSERT/UPDATE/DELETE
-- for the two tables the UI actually mutates from the client. The other
-- ad_* tables (ad_recommendations, ad_targets, meta_insights_daily,
-- meta_actions_log, meta_cron_runs) are still written exclusively by edge
-- functions, so their SELECT-only policies stay as-is.

-- =============================================================================
-- ad_backlog — admin INSERT / UPDATE / DELETE
-- =============================================================================

DROP POLICY IF EXISTS "admin_insert_ad_backlog" ON public.ad_backlog;
CREATE POLICY "admin_insert_ad_backlog"
  ON public.ad_backlog FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

DROP POLICY IF EXISTS "admin_update_ad_backlog" ON public.ad_backlog;
CREATE POLICY "admin_update_ad_backlog"
  ON public.ad_backlog FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

DROP POLICY IF EXISTS "admin_delete_ad_backlog" ON public.ad_backlog;
CREATE POLICY "admin_delete_ad_backlog"
  ON public.ad_backlog FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );

-- =============================================================================
-- ad_variant_proposals — admin UPDATE (addVariantToBacklog marks used=true,
-- discardVariant also marks used=true). INSERT stays service-role-only since
-- variants are produced by the Claude cron, not the UI. DELETE is not used.
-- =============================================================================

DROP POLICY IF EXISTS "admin_update_ad_variant_proposals" ON public.ad_variant_proposals;
CREATE POLICY "admin_update_ad_variant_proposals"
  ON public.ad_variant_proposals FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.user_type = 'admin'
    )
  );
