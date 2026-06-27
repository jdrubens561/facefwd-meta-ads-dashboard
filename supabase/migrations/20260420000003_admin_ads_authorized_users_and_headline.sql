-- Phase 4a: lets the admin borrow other users' twins + scene images for ads,
-- and adds a headline overlay field to ad_backlog.

create table if not exists public.admin_ads_authorized_users (
  user_id       uuid        primary key references auth.users(id) on delete cascade,
  display_name  text,
  note          text,
  authorized_at timestamptz default now()
);

alter table public.admin_ads_authorized_users enable row level security;

drop policy if exists "admin_select_admin_ads_authorized_users" on public.admin_ads_authorized_users;
create policy "admin_select_admin_ads_authorized_users"
  on public.admin_ads_authorized_users for select
  to authenticated
  using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.user_type = 'admin'));

comment on table public.admin_ads_authorized_users is
  'User IDs whose AI twins and scene_images the admin-ads pipeline may use. Populated manually by the admin after receiving explicit permission from each creator.';

alter table public.ad_backlog add column if not exists headline_text text;
alter table public.ad_backlog add column if not exists headline_style_id text default 'classic'
  check (headline_style_id in ('classic', 'classic-progressive', 'bounce', 'karaoke', 'boxed-word', 'minimal-fade'));
alter table public.ad_backlog add column if not exists headline_duration_seconds numeric(3,1) default 5.0
  check (headline_duration_seconds >= 1.0 and headline_duration_seconds <= 15.0);

comment on column public.ad_backlog.headline_text is
  'Optional headline text rendered as an upper-third overlay for the first headline_duration_seconds of the video. Styled to match the subtitle renderer.';
