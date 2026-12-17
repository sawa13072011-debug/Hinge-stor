create table if not exists public.bot_links (
  telegram_id bigint primary key,
  profile_id uuid not null unique references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);

revoke all on table public.bot_links from public, anon, authenticated;
grant all on table public.bot_links to service_role;

create table if not exists public.promo_codes (
  code text primary key check (code = upper(code)),
  stars integer not null check (stars > 0),
  is_active boolean not null default true,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.promo_redemptions (
  code text not null references public.promo_codes(code) on delete cascade,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  stars_awarded integer not null check (stars_awarded > 0),
  status text not null check (status in ('processing', 'balance_updated', 'redeemed', 'manual_review')),
  created_at timestamptz not null default now(),
  primary key (code, profile_id)
);

revoke all on table public.promo_codes, public.promo_redemptions from public, anon, authenticated;
grant all on table public.promo_codes, public.promo_redemptions to service_role;
