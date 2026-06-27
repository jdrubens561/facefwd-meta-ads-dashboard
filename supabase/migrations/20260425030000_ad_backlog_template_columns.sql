-- Phase 9: templated static-image rendering for ad_backlog.
--
-- Today static_image rows go through one of two paths: admin uploads a
-- file, or admin-ads-generate-static-image runs Gemini text-to-image.
-- Neither produces the dense, info-rich, scroll-stopping ad designs that
-- consistently win in the Meta Ad Library (e.g. ugly_baby.io's POV-
-- timeline format). Those need pixel-perfect text, exact gradients, and
-- repeatable layout — which Gemini can't deliver and a designer doing it
-- per-ad in Figma doesn't scale.
--
-- This migration adds the schema for a templated rendering pipeline:
-- admin-ads-render-template reads template_kind + template_data, runs
-- the matching Satori layout, captures PNG, uploads to ad-creatives.
--
--   template_kind: identifier for which layout to render. Open enum,
--     starting with 'pov_timeline'. Future templates (big_number,
--     before_after, comparison_table, etc.) add to the check constraint.
--   template_data: schema-flexible JSON payload consumed by the
--     matching renderer. Per-template shape lives in the edge function.

alter table public.ad_backlog
  add column if not exists template_kind text
    check (template_kind is null or template_kind in ('pov_timeline'));

alter table public.ad_backlog add column if not exists template_data jsonb;

comment on column public.ad_backlog.template_kind is
  'When set, admin-ads-render-template renders a pixel-perfect PNG from template_data via Satori instead of routing through Gemini text-to-image. When null, the row falls back to Gemini for image generation. Open enum keyed off layout name (pov_timeline = ugly_baby.io-style timeline scroll).';
comment on column public.ad_backlog.template_data is
  'Schema-flexible JSON consumed by the renderer matching template_kind. For pov_timeline: { eyebrow, headline, rows: [{label, quote, stage}], tagline, domain, cta }. Stage values map to gradient colors (good=green, warning=yellow, alert=orange, danger=red, fail=neutral X).';

-- Backfill the realtors-static-pain-v1 row as the first POV-timeline test.
-- Other 19 rows continue to fall back to Gemini until we wire them up too.
update public.ad_backlog set
  template_kind = 'pov_timeline',
  template_data = jsonb_build_object(
    'eyebrow', '90-DAY DECISION TIMELINE',
    'headline', 'POV: a buyer scrolling Zillow at 11pm picks an agent',
    'rows', jsonb_build_array(
      jsonb_build_object('label', 'Day 1', 'quote', '"Just looking — no rush"', 'stage', 'good'),
      jsonb_build_object('label', 'Day 4', 'quote', '"Saw her listing reels on Instagram"', 'stage', 'good'),
      jsonb_build_object('label', 'Day 12', 'quote', '"She''s all over my feed now"', 'stage', 'warning'),
      jsonb_build_object('label', 'Day 23', 'quote', '"I trust her — she''s everywhere"', 'stage', 'warning'),
      jsonb_build_object('label', 'Day 31', 'quote', '"She''s the only agent I''ve actually seen"', 'stage', 'alert'),
      jsonb_build_object('label', 'Day 45', 'quote', '"Booked a tour with her"', 'stage', 'danger'),
      jsonb_build_object('label', 'Day 60', 'quote', 'You weren''t even on the list.', 'stage', 'fail')
    ),
    'tagline', 'Be the agent in their feed.',
    'domain', 'facefwd.ai/for/realtors',
    'cta', 'Start free →'
  )
where external_ref = 'realtors-static-pain-v1';
