create table if not exists public.bot_links (
  telegram_id bigint primary key,
  profile_id uuid not null unique references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);

revoke all on table public.bot_links from public, anon, authenticated;
grant all on table public.bot_links to service_role;

create table if not exists public.bot_orders (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  telegram_id bigint not null,
  username text,
  package_stars integer not null check (package_stars > 0),
  amount_rub integer not null check (amount_rub > 0),
  status text not null check (
    status in (
      'pending_payment',
      'awaiting_review',
      'processing',
      'balance_updated',
      'approved',
      'rejected',
      'manual_review'
    )
  ),
  created_at timestamptz not null default now(),
  reviewed_by text,
  reviewed_at timestamptz
);

create unique index if not exists bot_orders_one_active_per_telegram
  on public.bot_orders (telegram_id)
  where status in (
    'pending_payment',
    'awaiting_review',
    'processing',
    'balance_updated',
    'manual_review'
  );

revoke all on table public.bot_orders from public, anon, authenticated;
grant all on table public.bot_orders to service_role;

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
