create table if not exists public.bot_links (
  telegram_id bigint primary key,
  profile_id uuid not null unique references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);

revoke all on table public.bot_links from public, anon, authenticated;
grant all on table public.bot_links to service_role;
