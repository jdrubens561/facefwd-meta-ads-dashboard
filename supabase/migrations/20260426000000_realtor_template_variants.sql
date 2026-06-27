-- Phase 9b: extend template_kind enum + backfill all 5 realtor static
-- rows with template_data tailored to each angle.
--
-- Template assignment (per the paid-ads-skill mapping):
--   Pain         → pov_timeline ("buyer picks the visible competitor")
--   Outcome      → stat_card    ("3x" hero stat)
--   Social Proof → quote_card   (Jeremy Gonzalez verbatim)
--   Curiosity   → pov_timeline ("the top agent's Mon-Fri")
--   Reveal       → stat_card    ("100% AI" hero stat)
--
-- Same Sparkles button on each row regenerates via the matching layout
-- in admin-ads-render-template. New constraint values: stat_card,
-- quote_card. Existing pov_timeline kept.

alter table public.ad_backlog
  drop constraint if exists ad_backlog_template_kind_check;
alter table public.ad_backlog
  add constraint ad_backlog_template_kind_check
  check (template_kind is null or template_kind in (
    'pov_timeline', 'stat_card', 'quote_card'
  ));

-- ── Realtors · Pain (already on pov_timeline — refresh anyway) ──────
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

-- ── Realtors · Outcome → stat_card ──────────────────────────────────
update public.ad_backlog set
  template_kind = 'stat_card',
  template_data = jsonb_build_object(
    'eyebrow', 'REAL ESTATE · 60 DAYS WITH FACEFWD',
    'hero_stat', '3x',
    'hero_label', 'more listing inquiries',
    'supporting', '0 videos filmed.',
    'tagline', 'One selfie. 4 reels a week.',
    'domain', 'facefwd.ai/for/realtors',
    'cta', 'Start free →'
  )
where external_ref = 'realtors-static-outcome-v1';

-- ── Realtors · Social Proof → quote_card (Jeremy verbatim) ──────────
update public.ad_backlog set
  template_kind = 'quote_card',
  template_data = jsonb_build_object(
    'eyebrow', 'REALTORS USING FACEFWD',
    'quote', '"My own cousin watched six of my videos before he realized they weren''t actually filmed. I post 4 listing reels a week now without touching a camera."',
    'attribution_name', 'Jeremy Gonzalez',
    'attribution_role', 'Realtor · Keller Williams Connecticut',
    'attribution_handle', '@jeremygonzalez.ct.realtor',
    'tagline', 'Be the agent in their feed.',
    'domain', 'facefwd.ai/for/realtors',
    'cta', 'Start free →'
  )
where external_ref = 'realtors-static-social-proof-v1';

-- ── Realtors · Curiosity → pov_timeline (top agent's week) ──────────
update public.ad_backlog set
  template_kind = 'pov_timeline',
  template_data = jsonb_build_object(
    'eyebrow', 'WHAT THE TOP AGENT IN YOUR MLS DOES',
    'headline', 'Her Monday is your whole week.',
    'rows', jsonb_build_array(
      jsonb_build_object('label', 'Mon 6:00am', 'quote', 'Coffee. Reviews 5 ad scripts on her phone.', 'stage', 'good'),
      jsonb_build_object('label', 'Mon 6:08am', 'quote', 'Approves them. AI twin records all 5.', 'stage', 'good'),
      jsonb_build_object('label', 'Mon-Fri', 'quote', 'Videos auto-post to IG, TikTok, FB, LinkedIn.', 'stage', 'warning'),
      jsonb_build_object('label', 'Tue', 'quote', 'On a showing. 2 buyer DMs from yesterday''s reel.', 'stage', 'warning'),
      jsonb_build_object('label', 'Thu', 'quote', 'Closing. Listing inquiry from someone who saw 3 of her videos.', 'stage', 'alert'),
      jsonb_build_object('label', 'Fri', 'quote', '"You''re the only agent I''ve seen all week"', 'stage', 'danger'),
      jsonb_build_object('label', 'Your week', 'quote', 'Wondering what to post.', 'stage', 'fail')
    ),
    'tagline', 'Her secret isn''t filming.',
    'domain', 'facefwd.ai/for/realtors',
    'cta', 'Steal her playbook →'
  )
where external_ref = 'realtors-static-curiosity-v1';

-- ── Realtors · Reveal → stat_card (100% AI) ─────────────────────────
update public.ad_backlog set
  template_kind = 'stat_card',
  template_data = jsonb_build_object(
    'eyebrow', 'THIS IMAGE WAS RENDERED BY CODE',
    'hero_stat', '100%',
    'hero_label', 'of my listing reels are now AI.',
    'supporting', 'I haven''t filmed in 90 days.',
    'tagline', 'One selfie. Unlimited videos.',
    'domain', 'facefwd.ai/for/realtors',
    'cta', 'Make your twin →'
  )
where external_ref = 'realtors-static-reveal-v1';
