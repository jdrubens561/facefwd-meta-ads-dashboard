-- Replace the auto-elaborated prompts from 20260425010000 with the
-- verbatim "Base image concept" copy from the Notion doc
-- (https://www.notion.so/Meta-Ads-20-Video-Launch-Plan-...). The doc's
-- copy is intentionally tighter than what I padded out — keeping the
-- prompts short and concrete tends to give Gemini cleaner outputs than
-- long instruction-laden text.

update public.ad_backlog set creative_spec =
  'Photorealistic iPhone mockup showing an Instagram profile grid filled with 12+ listing reel thumbnails (homes, ''JUST LISTED'' graphics, interior shots, neighborhood streets). Follower count visible at top (e.g. ''12.4K followers''). Phone composed over a soft-focus golden-hour exterior of a beautiful suburban home with a ''Just Listed'' sign blurred in the background.'
where ad_format = 'static_image'
  and external_ref like 'realtors-static-%';

update public.ad_backlog set creative_spec =
  'Warm therapy-office side-table flat-lay: a steaming ceramic mug of tea, a small potted plant, and an iPhone propped up against the mug. Phone screen shows a practice-management calendar with every appointment slot marked BOOKED in soft green. Warm window light spilling across the scene from the left. Cozy, calm, editorial.'
where ad_format = 'static_image'
  and external_ref like 'therapists-static-%';

update public.ad_backlog set creative_spec =
  'Open MacBook on a mahogany executive desk, soft-focus leather chair and floor-to-ceiling bookshelf of business classics behind, single warm desk lamp. Screen shows a LinkedIn profile view: bio line ''Executive Coach | C-suite Leadership,'' a feed of 15+ video posts visible in the scroll, and a ''3'' messages notification badge in the nav.'
where ad_format = 'static_image'
  and external_ref like 'executive-coaches-static-%';

update public.ad_backlog set creative_spec =
  'Flat-lay photorealistic iPhone screen mockup showing a LinkedIn conversation thread. Outgoing message (left-aligned): ''Quick 30-sec video for you about the Senior Engineering role'' with a visible video thumbnail. Incoming reply (right-aligned): ''Hey, thanks for the video — happy to chat this week.'' Timestamps show a reply within minutes. Phone rests on a closed laptop in a clean modern desk setting.'
where ad_format = 'static_image'
  and external_ref like 'recruiters-static-%';
