-- Our Space — Step 2: Supabase Schema, Private Storage & Row Level Security
-- Run this entire script in the Supabase SQL Editor (Dashboard -> SQL Editor -> New query).

create extension if not exists pgcrypto;

-- 1. Allowlist table: ONLY these two verified emails can access this space.
create table if not exists public.allowed_members (
  email text primary key,
  role text not null unique check (role in ('her', 'me')),
  display_name text not null,
  created_at timestamptz not null default now()
);

-- Real allowlisted emails for Her and Me:
insert into public.allowed_members (email, role, display_name)
values
  ('architakundu2004@gmail.com', 'her', 'Her'),
  ('nagrajnag32633@gmail.com', 'me', 'Me')
on conflict (role) do update
  set email = excluded.email,
      display_name = excluded.display_name;

alter table public.allowed_members enable row level security;

-- Keep SECURITY DEFINER helper in a non-exposed private schema.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.current_member_role()
returns text
language sql
stable
security definer
set search_path = public, auth
as $$
  select m.role
  from public.allowed_members m
  join auth.users u on lower(u.email) = lower(m.email)
  where u.id = auth.uid()
    and u.email_confirmed_at is not null
  limit 1;
$$;

revoke all on function private.current_member_role() from public;
grant execute on function private.current_member_role() to authenticated;

drop policy if exists "Member can read own role" on public.allowed_members;
create policy "Member can read own role"
  on public.allowed_members
  for select
  to authenticated
  using (role = private.current_member_role());

-- 2. Reels (saved until deleted)
create table if not exists public.reels (
  id uuid primary key default gen_random_uuid(),
  person text not null check (person in ('her', 'me')),
  url text not null check (url ~* '^https?://'),
  created_at timestamptz not null default now()
);

create index if not exists reels_created_at_idx on public.reels (created_at desc);

alter table public.reels enable row level security;

drop policy if exists "Members can read reels" on public.reels;
create policy "Members can read reels"
  on public.reels
  for select
  to authenticated
  using (private.current_member_role() is not null);

drop policy if exists "Member can insert own reels" on public.reels;
create policy "Member can insert own reels"
  on public.reels
  for insert
  to authenticated
  with check (person = private.current_member_role());

drop policy if exists "Member can delete own reels" on public.reels;
create policy "Member can delete own reels"
  on public.reels
  for delete
  to authenticated
  using (person = private.current_member_role());

-- 3. Daily life thoughts (expire 24 hours after posting)
create table if not exists public.daily_posts (
  id uuid primary key default gen_random_uuid(),
  person text not null check (person in ('her', 'me')),
  text text not null check (char_length(trim(text)) between 1 and 1200),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);

create index if not exists daily_posts_expires_at_idx on public.daily_posts (expires_at);

alter table public.daily_posts enable row level security;

drop policy if exists "Members can read unexpired daily posts" on public.daily_posts;
create policy "Members can read unexpired daily posts"
  on public.daily_posts
  for select
  to authenticated
  using (private.current_member_role() is not null and expires_at > now());

drop policy if exists "Member can insert own daily posts" on public.daily_posts;
create policy "Member can insert own daily posts"
  on public.daily_posts
  for insert
  to authenticated
  with check (person = private.current_member_role());

drop policy if exists "Member can delete own daily posts" on public.daily_posts;
create policy "Member can delete own daily posts"
  on public.daily_posts
  for delete
  to authenticated
  using (person = private.current_member_role());

-- 4. One photo a day (one per rolling 24h window per person, expires after 24h)
create table if not exists public.daily_photos (
  id uuid primary key default gen_random_uuid(),
  person text not null check (person in ('her', 'me')),
  storage_path text not null unique,
  caption text check (caption is null or char_length(caption) <= 160),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);

create index if not exists daily_photos_expires_at_idx on public.daily_photos (expires_at);

alter table public.daily_photos enable row level security;

drop policy if exists "Members can read unexpired photos" on public.daily_photos;
create policy "Members can read unexpired photos"
  on public.daily_photos
  for select
  to authenticated
  using (private.current_member_role() is not null and expires_at > now());

drop policy if exists "Member can insert one photo per 24h" on public.daily_photos;
create policy "Member can insert one photo per 24h"
  on public.daily_photos
  for insert
  to authenticated
  with check (
    person = private.current_member_role()
    and not exists (
      select 1
      from public.daily_photos p
      where p.person = private.current_member_role()
        and p.expires_at > now()
    )
  );

drop policy if exists "Member can delete own photos" on public.daily_photos;
create policy "Member can delete own photos"
  on public.daily_photos
  for delete
  to authenticated
  using (person = private.current_member_role());

-- 5. Private Storage bucket for daily photos
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'moments',
  'moments',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 5242880,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Members can view moments photos" on storage.objects;
create policy "Members can view moments photos"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'moments'
    and private.current_member_role() is not null
  );

drop policy if exists "Member can upload to own moments folder" on storage.objects;
create policy "Member can upload to own moments folder"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'moments'
    and private.current_member_role() is not null
    and (storage.foldername(name))[1] = private.current_member_role()
  );

drop policy if exists "Member can delete own moments photos" on storage.objects;
create policy "Member can delete own moments photos"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'moments'
    and private.current_member_role() is not null
    and (storage.foldername(name))[1] = private.current_member_role()
  );

-- 5b. Shared background photos (up to 10 photos shuffled across the page)
create table if not exists public.background_photos (
  id uuid primary key default gen_random_uuid(),
  person text not null check (person in ('her', 'me')),
  storage_path text not null unique,
  created_at timestamptz not null default now()
);

create index if not exists background_photos_created_at_idx on public.background_photos (created_at desc);

alter table public.background_photos enable row level security;

drop policy if exists "Members can read background photos" on public.background_photos;
create policy "Members can read background photos"
  on public.background_photos
  for select
  to authenticated
  using (private.current_member_role() is not null);

drop policy if exists "Members can insert up to 10 background photos" on public.background_photos;
create policy "Members can insert up to 10 background photos"
  on public.background_photos
  for insert
  to authenticated
  with check (
    person = private.current_member_role()
    and (select count(*) from public.background_photos) < 10
  );

drop policy if exists "Members can delete background photos" on public.background_photos;
create policy "Members can delete background photos"
  on public.background_photos
  for delete
  to authenticated
  using (private.current_member_role() is not null);

drop policy if exists "Members can upload shared background photos" on storage.objects;
create policy "Members can upload shared background photos"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'moments'
    and private.current_member_role() is not null
    and (storage.foldername(name))[1] = 'backgrounds'
  );

drop policy if exists "Members can delete shared background photos" on storage.objects;
create policy "Members can delete shared background photos"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'moments'
    and private.current_member_role() is not null
    and (storage.foldername(name))[1] = 'backgrounds'
  );

-- 6. Enable Realtime updates so moments appear live on both phones
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reels'
  ) then
    alter publication supabase_realtime add table public.reels;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'daily_posts'
  ) then
    alter publication supabase_realtime add table public.daily_posts;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'daily_photos'
  ) then
    alter publication supabase_realtime add table public.daily_photos;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'background_photos'
  ) then
    alter publication supabase_realtime add table public.background_photos;
  end if;
end $$;
