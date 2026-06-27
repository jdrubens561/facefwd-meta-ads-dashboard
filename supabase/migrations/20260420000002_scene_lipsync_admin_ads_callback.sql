-- Add admin_ads_callback to scene_lipsync_jobs. When set, the post-completion
-- dispatcher (check-scene-lipsync-job-status) calls admin-ads-finalize-video
-- instead of autopilot-finalize-video. Autopilot path is unchanged.
alter table public.scene_lipsync_jobs
  add column if not exists admin_ads_callback jsonb;

comment on column public.scene_lipsync_jobs.admin_ads_callback is
  'Callback payload for admin-ads-finalize-video. Mutually exclusive with autopilot_callback. Contains { ad_backlog_id, aspect_ratio, subtitle_style_id, subtitle_customization }.';
