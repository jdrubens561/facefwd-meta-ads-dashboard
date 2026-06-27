-- Backfill `creative_spec` (the user-editable prompt for static-image
-- generation) on the 20 seeded static_image rows with the ICP default
-- prompts that admin-ads-generate-static-image falls back to today.
--
-- Why: opening a seeded row in the Edit modal showed an empty "Image
-- prompt" textarea, but the edge function was actually using a hardcoded
-- ICP default behind the scenes. That makes the prompt that gets sent
-- invisible/uneditable. Backfilling makes "what you see is what's sent" —
-- admins can edit per-row and a regen picks up the change.
--
-- Only updates rows where creative_spec is null/blank, so any prompt the
-- admin has already customized is preserved.

-- ── Realtors ────────────────────────────────────────────────────────────
update public.ad_backlog set creative_spec =
  'Photorealistic editorial mockup of an iPhone displaying an Instagram profile grid filled with 12+ real estate listing reel thumbnails — exterior shots of homes, "JUST LISTED" graphic tiles, interior staging, neighborhood streets. Follower count "12.4K followers" visible at the top of the profile. The phone is composed over a soft-focus golden-hour exterior of a beautiful suburban home with a blurred "Just Listed" sign in the background. 4:5 aspect ratio (1080x1350). Clean, no text or headline overlays — only the natural in-app UI text on the phone screen.'
where ad_format = 'static_image'
  and external_ref like 'realtors-static-%'
  and (creative_spec is null or btrim(creative_spec) = '');

-- ── Therapists ──────────────────────────────────────────────────────────
update public.ad_backlog set creative_spec =
  'Warm therapy-office side-table flat-lay shot from above at a slight angle: a steaming ceramic mug of tea, a small potted succulent or plant, and an iPhone propped up at a slight tilt against the mug. The iPhone screen shows a practice-management calendar with every appointment slot for the week marked "BOOKED" in soft sage-green. Warm afternoon window light spilling across the scene from the left, soft shadows. Cozy, calm, editorial photography aesthetic. 4:5 aspect ratio (1080x1350). No text or headline overlays — only the natural calendar UI on the phone screen.'
where ad_format = 'static_image'
  and external_ref like 'therapists-static-%'
  and (creative_spec is null or btrim(creative_spec) = '');

-- ── Executive Coaches ───────────────────────────────────────────────────
update public.ad_backlog set creative_spec =
  'An open MacBook Pro on a mahogany executive desk, soft-focus leather chair and floor-to-ceiling bookshelf of business hardcover classics behind it, single warm desk lamp glowing. The MacBook screen shows a LinkedIn profile page: bio line reads "Executive Coach | C-suite Leadership", a feed of 15+ video posts visible in the scroll below the bio, and a "3" messages notification badge in the top nav. 4:5 aspect ratio (1080x1350). Editorial, premium, no headline text overlays — only the natural LinkedIn UI on the screen.'
where ad_format = 'static_image'
  and external_ref like 'executive-coaches-static-%'
  and (creative_spec is null or btrim(creative_spec) = '');

-- ── Recruiters ──────────────────────────────────────────────────────────
update public.ad_backlog set creative_spec =
  'Photorealistic flat-lay shot from directly above: an iPhone screen mockup showing a LinkedIn conversation thread. Outgoing message bubble (left-aligned, gray): "Quick 30-sec video for you about the Senior Engineering role" with a visible video thumbnail attached. Incoming reply bubble (right-aligned, blue): "Hey, thanks for the video — happy to chat this week." Timestamps in the thread show the reply came within minutes. Phone rests on a closed silver MacBook in a clean modern desk setting with soft natural light. 4:5 aspect ratio (1080x1350). No headline text overlays — only the natural LinkedIn UI in the conversation.'
where ad_format = 'static_image'
  and external_ref like 'recruiters-static-%'
  and (creative_spec is null or btrim(creative_spec) = '');
