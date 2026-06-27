-- Extend ad_backlog for the admin-ads generation pipeline.
-- Adds columns tracking the scene → lipsync → subtitle pipeline and the
-- final ready-to-launch video URL.

alter table public.ad_backlog
  add column if not exists generation_status text
    default 'planned'
    check (generation_status in (
      'planned',
      'generating_scene',
      'generating_lipsync',
      'generating_subtitles',
      'completed',
      'failed'
    ));

alter table public.ad_backlog add column if not exists twin_id uuid;
alter table public.ad_backlog add column if not exists lipsync_script text;
alter table public.ad_backlog add column if not exists scene_image_id uuid;
alter table public.ad_backlog add column if not exists scene_image_url text;
alter table public.ad_backlog add column if not exists lipsync_job_id uuid;
alter table public.ad_backlog add column if not exists final_video_url text;
alter table public.ad_backlog add column if not exists generation_error text;
alter table public.ad_backlog add column if not exists aspect_ratio text default '9:16'
  check (aspect_ratio in ('9:16', '1:1', '4:3', '16:9'));
alter table public.ad_backlog add column if not exists source text default 'manual'
  check (source in ('manual', 'csv', 'variant'));
alter table public.ad_backlog add column if not exists variant_proposal_id bigint;

update public.ad_backlog set generation_status = 'planned' where generation_status is null;

create index if not exists idx_ad_backlog_generation_status
  on public.ad_backlog (generation_status, created_at desc);

create index if not exists idx_ad_backlog_variant_proposal
  on public.ad_backlog (variant_proposal_id)
  where variant_proposal_id is not null;

comment on column public.ad_backlog.generation_status is
  'Pipeline stage: planned → generating_scene → generating_lipsync → generating_subtitles → completed | failed. Distinct from status which tracks Meta-side lifecycle (planned/live/killed).';
comment on column public.ad_backlog.source is
  'Origin of the row: manual (admin entry), csv (Notion import), variant (materialized from ad_variant_proposals).';
