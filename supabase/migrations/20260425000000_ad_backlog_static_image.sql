-- Phase 8: static-image ad support for ad_backlog.
--
-- Today every backlog row is a video that runs through the
-- scene → lipsync → subtitle pipeline. The Meta Ads 20-Video Launch Plan
-- (Notion) adds a parallel 20 static-image ads (5 angles × 4 ICPs) where
-- the asset is a pre-produced image (Figma + Flux/Ideogram, NOT the AI
-- twin generator). This migration:
--
--   1. Adds ad_format / final_image_url / headline_overlay columns.
--   2. Allows the 4:5 aspect ratio (Meta feed standard for static).
--   3. Creates a public `ad-creatives` storage bucket with admin-only
--      writes, used by the AdminAds UI to upload pre-produced images.
--   4. Seeds the 20 static ad rows from the Notion plan so an admin
--      doesn't have to import a CSV — they just upload an image to each.

-- =============================================================================
-- 1. Columns
-- =============================================================================

alter table public.ad_backlog
  add column if not exists ad_format text not null default 'video'
    check (ad_format in ('video', 'static_image'));

alter table public.ad_backlog add column if not exists final_image_url text;
alter table public.ad_backlog add column if not exists headline_overlay text;

comment on column public.ad_backlog.ad_format is
  'Creative format: "video" (default — runs through scene+lipsync+subtitle pipeline, launches as Meta video_data creative) or "static_image" (admin uploads pre-produced image, launches as Meta link_data creative with image_hash).';
comment on column public.ad_backlog.final_image_url is
  'Public URL of the launchable static image. For ad_format=static_image, this is what admin-meta-launch-ad uploads to /act_{id}/adimages. Null for video rows.';
comment on column public.ad_backlog.headline_overlay is
  'In-image headline burned onto the static image during external production (Figma). Documentation/reference only — the launcher passes headline_text to Meta. Often the same string as headline_text but they may differ if the in-image text is shortened.';

-- =============================================================================
-- 2. Aspect ratio: allow 4:5 (Meta feed static)
-- =============================================================================

-- Original constraint was added inline by 20260420000001 with the auto-generated
-- name ad_backlog_aspect_ratio_check. Drop + recreate to add '4:5'.
alter table public.ad_backlog drop constraint if exists ad_backlog_aspect_ratio_check;
alter table public.ad_backlog
  add constraint ad_backlog_aspect_ratio_check
  check (aspect_ratio in ('9:16', '1:1', '4:3', '16:9', '4:5'));

-- =============================================================================
-- 3. Storage bucket for uploaded ad creatives
-- =============================================================================

insert into storage.buckets (id, name, public)
  values ('ad-creatives', 'ad-creatives', true)
  on conflict (id) do nothing;

-- Public read so Meta can fetch image URLs from the launcher.
drop policy if exists "ad_creatives_public_read" on storage.objects;
create policy "ad_creatives_public_read"
  on storage.objects for select
  using (bucket_id = 'ad-creatives');

-- Admin (profiles.user_type='admin') can write — same gate as ad_backlog mutations.
drop policy if exists "ad_creatives_admin_insert" on storage.objects;
create policy "ad_creatives_admin_insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'ad-creatives'
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.user_type = 'admin'
    )
  );

drop policy if exists "ad_creatives_admin_update" on storage.objects;
create policy "ad_creatives_admin_update"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'ad-creatives'
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.user_type = 'admin'
    )
  );

drop policy if exists "ad_creatives_admin_delete" on storage.objects;
create policy "ad_creatives_admin_delete"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'ad-creatives'
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.user_type = 'admin'
    )
  );

-- =============================================================================
-- 4. Seed: 20 static ad rows from the Notion plan
-- =============================================================================
--   Source: "🎬 Meta Ads — 20-Video Launch Plan" → "Static image campaign" section.
--   ICPs: realtors, therapists, executive-coaches, recruiters.
--   Angles: pain, outcome, social_proof, curiosity, reveal.
--   Each row: title, headline (Meta + in-image overlay), per-ICP shared
--   primary text (caption), UTM-tagged destination URL. Aspect = 4:5
--   (Meta feed default; can be re-exported to 9:16 in production).
--   `final_image_url` left null — admin uploads via the UI.

insert into public.ad_backlog (
  external_ref, ad_format, status, generation_status, source,
  title, headline_text, headline_overlay, meta_primary_text,
  meta_destination_url, cta_text, aspect_ratio
) values
  -- Realtors
  ('realtors-static-pain-v1', 'static_image', 'planned', 'planned', 'manual',
   'Realtors · Static · Pain',
   'The Agent In The Feed Got Your Listing.',
   'The Agent In The Feed Got Your Listing.',
   'One selfie. 15 seconds of voice. 4 listing videos a week — no filming.',
   'https://facefwd.ai/for/realtors?utm_source=meta&utm_medium=paid&utm_campaign=realtors&utm_content=static_pain_v1',
   'LEARN_MORE', '4:5'),
  ('realtors-static-outcome-v1', 'static_image', 'planned', 'planned', 'manual',
   'Realtors · Static · Outcome',
   '4 Listing Reels A Week. 0 Filmed.',
   '4 Listing Reels A Week. 0 Filmed.',
   'One selfie. 15 seconds of voice. 4 listing videos a week — no filming.',
   'https://facefwd.ai/for/realtors?utm_source=meta&utm_medium=paid&utm_campaign=realtors&utm_content=static_outcome_v1',
   'LEARN_MORE', '4:5'),
  ('realtors-static-social-proof-v1', 'static_image', 'planned', 'planned', 'manual',
   'Realtors · Static · Social Proof',
   'Inquiries Tripled. Haven''t Filmed.',
   'Inquiries Tripled. Haven''t Filmed.',
   'One selfie. 15 seconds of voice. 4 listing videos a week — no filming.',
   'https://facefwd.ai/for/realtors?utm_source=meta&utm_medium=paid&utm_campaign=realtors&utm_content=static_social_proof_v1',
   'LEARN_MORE', '4:5'),
  ('realtors-static-curiosity-v1', 'static_image', 'planned', 'planned', 'manual',
   'Realtors · Static · Curiosity',
   'Your Top Competitor Uses An AI Twin.',
   'Your Top Competitor Uses An AI Twin.',
   'One selfie. 15 seconds of voice. 4 listing videos a week — no filming.',
   'https://facefwd.ai/for/realtors?utm_source=meta&utm_medium=paid&utm_campaign=realtors&utm_content=static_curiosity_v1',
   'LEARN_MORE', '4:5'),
  ('realtors-static-reveal-v1', 'static_image', 'planned', 'planned', 'manual',
   'Realtors · Static · Reveal',
   'This Photo Is Real. The Videos? AI.',
   'This Photo Is Real. The Videos? AI.',
   'One selfie. 15 seconds of voice. 4 listing videos a week — no filming.',
   'https://facefwd.ai/for/realtors?utm_source=meta&utm_medium=paid&utm_campaign=realtors&utm_content=static_reveal_v1',
   'LEARN_MORE', '4:5'),

  -- Therapists
  ('therapists-static-pain-v1', 'static_image', 'planned', 'planned', 'manual',
   'Therapists · Static · Pain',
   'Her Waitlist: 6 Weeks. Yours: Empty.',
   'Her Waitlist: 6 Weeks. Yours: Empty.',
   'Short, warm psychoeducational videos that fill your practice — without filming.',
   'https://facefwd.ai/for/therapists?utm_source=meta&utm_medium=paid&utm_campaign=therapists&utm_content=static_pain_v1',
   'LEARN_MORE', '4:5'),
  ('therapists-static-outcome-v1', 'static_image', 'planned', 'planned', 'manual',
   'Therapists · Static · Outcome',
   'Full Caseload In 3 Months. 0 Filming.',
   'Full Caseload In 3 Months. 0 Filming.',
   'Short, warm psychoeducational videos that fill your practice — without filming.',
   'https://facefwd.ai/for/therapists?utm_source=meta&utm_medium=paid&utm_campaign=therapists&utm_content=static_outcome_v1',
   'LEARN_MORE', '4:5'),
  ('therapists-static-social-proof-v1', 'static_image', 'planned', 'planned', 'manual',
   'Therapists · Static · Social Proof',
   '''I Chose You From Your Videos.''',
   '''I Chose You From Your Videos.''',
   'Short, warm psychoeducational videos that fill your practice — without filming.',
   'https://facefwd.ai/for/therapists?utm_source=meta&utm_medium=paid&utm_campaign=therapists&utm_content=static_social_proof_v1',
   'LEARN_MORE', '4:5'),
  ('therapists-static-curiosity-v1', 'static_image', 'planned', 'planned', 'manual',
   'Therapists · Static · Curiosity',
   'Therapists With Waitlists Do This.',
   'Therapists With Waitlists Do This.',
   'Short, warm psychoeducational videos that fill your practice — without filming.',
   'https://facefwd.ai/for/therapists?utm_source=meta&utm_medium=paid&utm_campaign=therapists&utm_content=static_curiosity_v1',
   'LEARN_MORE', '4:5'),
  ('therapists-static-reveal-v1', 'static_image', 'planned', 'planned', 'manual',
   'Therapists · Static · Reveal',
   'This Is Me. My Videos Are AI.',
   'This Is Me. My Videos Are AI.',
   'Short, warm psychoeducational videos that fill your practice — without filming.',
   'https://facefwd.ai/for/therapists?utm_source=meta&utm_medium=paid&utm_campaign=therapists&utm_content=static_reveal_v1',
   'LEARN_MORE', '4:5'),

  -- Executive Coaches
  ('executive-coaches-static-pain-v1', 'static_image', 'planned', 'planned', 'manual',
   'Executive Coaches · Static · Pain',
   '50,000 Coaches. Your Client Knows 10.',
   '50,000 Coaches. Your Client Knows 10.',
   'Daily leadership content that attracts CEO retainer clients — without spending a billable hour on production.',
   'https://facefwd.ai/for/executive-coaches?utm_source=meta&utm_medium=paid&utm_campaign=executive-coaches&utm_content=static_pain_v1',
   'LEARN_MORE', '4:5'),
  ('executive-coaches-static-outcome-v1', 'static_image', 'planned', 'planned', 'manual',
   'Executive Coaches · Static · Outcome',
   '$120K Retainer. 0 Videos Filmed.',
   '$120K Retainer. 0 Videos Filmed.',
   'Daily leadership content that attracts CEO retainer clients — without spending a billable hour on production.',
   'https://facefwd.ai/for/executive-coaches?utm_source=meta&utm_medium=paid&utm_campaign=executive-coaches&utm_content=static_outcome_v1',
   'LEARN_MORE', '4:5'),
  ('executive-coaches-static-social-proof-v1', 'static_image', 'planned', 'planned', 'manual',
   'Executive Coaches · Static · Social Proof',
   'CEOs Book Me From LinkedIn Now.',
   'CEOs Book Me From LinkedIn Now.',
   'Daily leadership content that attracts CEO retainer clients — without spending a billable hour on production.',
   'https://facefwd.ai/for/executive-coaches?utm_source=meta&utm_medium=paid&utm_campaign=executive-coaches&utm_content=static_social_proof_v1',
   'LEARN_MORE', '4:5'),
  ('executive-coaches-static-curiosity-v1', 'static_image', 'planned', 'planned', 'manual',
   'Executive Coaches · Static · Curiosity',
   'Best Coach ≠ Booked Coach.',
   'Best Coach ≠ Booked Coach.',
   'Daily leadership content that attracts CEO retainer clients — without spending a billable hour on production.',
   'https://facefwd.ai/for/executive-coaches?utm_source=meta&utm_medium=paid&utm_campaign=executive-coaches&utm_content=static_curiosity_v1',
   'LEARN_MORE', '4:5'),
  ('executive-coaches-static-reveal-v1', 'static_image', 'planned', 'planned', 'manual',
   'Executive Coaches · Static · Reveal',
   'This Is My AI Twin. Yours Can Post Too.',
   'This Is My AI Twin. Yours Can Post Too.',
   'Daily leadership content that attracts CEO retainer clients — without spending a billable hour on production.',
   'https://facefwd.ai/for/executive-coaches?utm_source=meta&utm_medium=paid&utm_campaign=executive-coaches&utm_content=static_reveal_v1',
   'LEARN_MORE', '4:5'),

  -- Recruiters
  ('recruiters-static-pain-v1', 'static_image', 'planned', 'planned', 'manual',
   'Recruiters · Static · Pain',
   'Your InMail Reply Rate Is 10%.',
   'Your InMail Reply Rate Is 10%.',
   'Personalized video InMails that triple your candidate reply rate — in 30 seconds per message.',
   'https://facefwd.ai/for/recruiters?utm_source=meta&utm_medium=paid&utm_campaign=recruiters&utm_content=static_pain_v1',
   'LEARN_MORE', '4:5'),
  ('recruiters-static-outcome-v1', 'static_image', 'planned', 'planned', 'manual',
   'Recruiters · Static · Outcome',
   '18% → 54% Reply Rate In 30 Days.',
   '18% → 54% Reply Rate In 30 Days.',
   'Personalized video InMails that triple your candidate reply rate — in 30 seconds per message.',
   'https://facefwd.ai/for/recruiters?utm_source=meta&utm_medium=paid&utm_campaign=recruiters&utm_content=static_outcome_v1',
   'LEARN_MORE', '4:5'),
  ('recruiters-static-social-proof-v1', 'static_image', 'planned', 'planned', 'manual',
   'Recruiters · Static · Social Proof',
   'CTO Replied In 10 Min. After 3 Years.',
   'CTO Replied In 10 Min. After 3 Years.',
   'Personalized video InMails that triple your candidate reply rate — in 30 seconds per message.',
   'https://facefwd.ai/for/recruiters?utm_source=meta&utm_medium=paid&utm_campaign=recruiters&utm_content=static_social_proof_v1',
   'LEARN_MORE', '4:5'),
  ('recruiters-static-curiosity-v1', 'static_image', 'planned', 'planned', 'manual',
   'Recruiters · Static · Curiosity',
   'Top Recruiters Send Video, Not Text.',
   'Top Recruiters Send Video, Not Text.',
   'Personalized video InMails that triple your candidate reply rate — in 30 seconds per message.',
   'https://facefwd.ai/for/recruiters?utm_source=meta&utm_medium=paid&utm_campaign=recruiters&utm_content=static_curiosity_v1',
   'LEARN_MORE', '4:5'),
  ('recruiters-static-reveal-v1', 'static_image', 'planned', 'planned', 'manual',
   'Recruiters · Static · Reveal',
   'This Photo Is Me. My InMails Are AI.',
   'This Photo Is Me. My InMails Are AI.',
   'Personalized video InMails that triple your candidate reply rate — in 30 seconds per message.',
   'https://facefwd.ai/for/recruiters?utm_source=meta&utm_medium=paid&utm_campaign=recruiters&utm_content=static_reveal_v1',
   'LEARN_MORE', '4:5')
on conflict (external_ref) do nothing;
