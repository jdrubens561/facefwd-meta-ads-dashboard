-- Phase 6: allow ad_backlog rows to reference a creator_avatar (unified voice+image)
-- in addition to an ai_twin. Exactly one of (twin_id, avatar_id) is expected
-- to be set per row; the picker enforces this on the client and the backend
-- validates it before generation.
alter table public.ad_backlog add column if not exists avatar_id uuid;

comment on column public.ad_backlog.avatar_id is
  'References public.creator_avatars.id. Mutually exclusive with twin_id — pick one persona per ad. Both may be null during backlog import before an admin assigns a persona.';
