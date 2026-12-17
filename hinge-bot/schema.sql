create table if not exists public.hinge_star_orders (
  id uuid primary key default gen_random_uuid(),
  hinge_user_id text not null,
  hinge_username text,
  telegram_id bigint not null,
  package_stars integer not null check (package_stars > 0),
  amount_rub integer not null check (amount_rub > 0),
  status text not null default 'pending_payment'
    check (status in ('pending_payment', 'awaiting_review', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by bigint
);

create index if not exists hinge_star_orders_status_created_idx
  on public.hinge_star_orders (status, created_at);

alter table public.hinge_star_orders enable row level security;

create or replace function public.hinge_process_star_order(
  p_order_id uuid,
  p_action text,
  p_admin_id bigint
)
returns table (
  order_status text,
  credited_stars integer,
  telegram_id bigint,
  amount_rub integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.hinge_star_orders%rowtype;
begin
  if p_action is null or p_action not in ('approve', 'reject') then
    raise exception 'Unsupported order action';
  end if;

  select *
    into v_order
    from public.hinge_star_orders
   where id = p_order_id
   for update;

  if not found then
    raise exception 'Order not found';
  end if;

  if v_order.status <> 'awaiting_review' then
    raise exception 'Order is not awaiting review';
  end if;

  if p_action = 'approve' then
    update public.users
       set stars = coalesce(stars, 0) + v_order.package_stars
     where id::text = v_order.hinge_user_id;

    if not found then
      raise exception 'Hinge user not found';
    end if;

    update public.hinge_star_orders
       set status = 'approved',
           reviewed_at = now(),
           reviewed_by = p_admin_id
     where id = p_order_id;

    v_order.status := 'approved';
  else
    update public.hinge_star_orders
       set status = 'rejected',
           reviewed_at = now(),
           reviewed_by = p_admin_id
     where id = p_order_id;

    v_order.status := 'rejected';
  end if;

  return query
    select v_order.status,
           case when p_action = 'approve' then v_order.package_stars else 0 end,
           v_order.telegram_id,
           v_order.amount_rub;
end;
$$;

revoke all on function public.hinge_process_star_order(uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.hinge_process_star_order(uuid, text, bigint) to service_role;
