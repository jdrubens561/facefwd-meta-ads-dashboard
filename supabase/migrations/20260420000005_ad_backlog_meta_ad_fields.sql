-- Phase 7: Meta-specific ad fields on ad_backlog so we can launch with
-- minimum admin input (only Ad Set must be picked).
alter table public.ad_backlog add column if not exists meta_primary_text text;
alter table public.ad_backlog add column if not exists meta_destination_url text;
alter table public.ad_backlog add column if not exists meta_link_description text;

comment on column public.ad_backlog.meta_primary_text is
  'Primary text shown above the video in the Meta feed (≤125 chars visible, front-load hook).';
comment on column public.ad_backlog.meta_destination_url is
  'UTM-tagged landing URL the CTA button points to. Stored per-ad so UTM content param varies by angle.';
comment on column public.ad_backlog.meta_link_description is
  'Optional short description shown below the headline in some placements. Usually null.';
