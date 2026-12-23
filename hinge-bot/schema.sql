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
  purchase_type text not null default 'stars'
    check (purchase_type in ('stars', 'collectible_username')),
  collectible_username text,
  package_stars integer check (package_stars > 0),
  amount_rub integer not null check (amount_rub > 0),
  status text not null check (
    status in (
      'pending_payment',
      'awaiting_review',
      'processing',
      'balance_updated',
      'approved',
      'rejected',
      'cancelled',
      'manual_review'
    )
  ),
  created_at timestamptz not null default now(),
  reviewed_by text,
  reviewed_at timestamptz
);

alter table public.bot_orders
  add column if not exists purchase_type text not null default 'stars';

alter table public.bot_orders
  add column if not exists collectible_username text;

alter table public.bot_orders
  alter column package_stars drop not null;

alter table public.bot_orders
  drop constraint if exists bot_orders_status_check;

alter table public.bot_orders
  add constraint bot_orders_status_check
  check (
    status in (
      'pending_payment',
      'awaiting_review',
      'processing',
      'balance_updated',
      'approved',
      'rejected',
      'cancelled',
      'manual_review'
    )
  );

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'bot_orders_purchase_type_check'
      and conrelid = 'public.bot_orders'::regclass
  ) then
    alter table public.bot_orders
      add constraint bot_orders_purchase_type_check
      check (purchase_type in ('stars', 'collectible_username'));
  end if;
end
$$;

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

create table if not exists public.bot_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

insert into public.bot_settings (key, value)
values
  ('star_packages', '[{"stars":100,"price":10},{"stars":500,"price":50},{"stars":1000,"price":100},{"stars":5000,"price":500}]'::jsonb),
  ('collectible_prices', '{"four":50,"five":30,"long":39}'::jsonb)
on conflict (key) do nothing;

revoke all on table public.bot_settings from public, anon, authenticated;
grant all on table public.bot_settings to service_role;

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
