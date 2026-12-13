-- OVERPRINT — who may create an order
--
-- Before this file the public page inserted straight into public.orders with
-- the anon key that ships inside checkout.js, and the ID photo went into the
-- bucket with the same key. Anyone who read the page could repeat that request
-- with curl as often as they liked: six scripted inserts in one second made six
-- orders and six Telegram messages to the owner, and the bucket took anonymous
-- uploads the same way.
--
-- Now an order is created by the place-order function and by nothing else:
--
--   * the page has to hold a ticket, issued by that function, single use, tied
--     to the caller's IP and short-lived (public.order_tickets);
--   * a burst from one network is capped by counters in the database, because
--     an edge function is not one process (public.order_throttle);
--   * the phone number on the order is capped too, so one number cannot fill
--     the table from many networks.
--
-- A real buyer sees none of it: the page asks for the ticket while the form is
-- being filled in, and sends it with the order.
--
-- The numbers live in the function's LIMITS block, not here.

create table if not exists public.order_throttle (
  key text primary key,
  hit_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.order_throttle enable row level security;
revoke all on table public.order_throttle from anon, authenticated;
grant all on table public.order_throttle to service_role;

-- One hit on one fixed window, the same rule as admin_throttle_hit in 0006.
-- Kept in its own table so a burst of fake orders can never spend, or be
-- spent by, the login's budget.
create or replace function public.order_throttle_hit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, hit_count integer, retry_after integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.order_throttle%rowtype;
begin
  insert into public.order_throttle (key) values (p_key)
  on conflict (key) do nothing;

  update public.order_throttle t
     set hit_count = case
           when t.window_started_at + make_interval(secs => p_window_seconds) <= now() then 1
           else t.hit_count + 1
         end,
         window_started_at = case
           when t.window_started_at + make_interval(secs => p_window_seconds) <= now() then now()
           else t.window_started_at
         end,
         updated_at = now()
   where t.key = p_key
   returning * into v;

  return query
    select v.hit_count <= p_limit,
           v.hit_count,
           greatest(
             1,
             ceil(extract(epoch from (v.window_started_at + make_interval(secs => p_window_seconds) - now())))::integer
           );
end $$;

revoke all on function public.order_throttle_hit(text, integer, integer) from public;
grant execute on function public.order_throttle_hit(text, integer, integer) to service_role;

-- All the windows for one caller in one round trip. The minute window is
-- checked first, so a burst is stopped before it spends the hour's budget.
create or replace function public.order_rate_hit(
  p_ip text,
  p_scope text,
  p_per_minute integer,
  p_per_hour integer,
  p_per_day integer
)
returns table (allowed boolean, retry_after integer, scope text)
language plpgsql
security definer
set search_path = public
as $$
declare
  w record;
  windows text[] := array['min', 'hour', 'day'];
  limits integer[] := array[p_per_minute, p_per_hour, p_per_day];
  lengths integer[] := array[60, 3600, 86400];
  i integer;
begin
  for i in 1..3 loop
    select * into w from public.order_throttle_hit(
      'rl:' || p_scope || ':' || p_ip || ':' || windows[i],
      limits[i],
      lengths[i]
    );
    if not w.allowed then
      return query select false, w.retry_after, windows[i];
      return;
    end if;
  end loop;

  return query select true, 0, ''::text;
end $$;

revoke all on function public.order_rate_hit(text, text, integer, integer, integer) from public;
grant execute on function public.order_rate_hit(text, text, integer, integer, integer) to service_role;

-- Tickets -------------------------------------------------------------------
-- Only the SHA-256 of the ticket is stored, so a stolen table row opens
-- nothing. A ticket is spent the moment an order is accepted for it.
create table if not exists public.order_tickets (
  token_hash text primary key,
  ip text not null,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_ref text
);

create index if not exists order_tickets_issued_idx on public.order_tickets (issued_at desc);

alter table public.order_tickets enable row level security;
revoke all on table public.order_tickets from anon, authenticated;
grant all on table public.order_tickets to service_role;

-- Single use, tied to the IP that asked for it, and it must still be alive.
-- The update is the check: two requests arriving together cannot both win.
create or replace function public.order_ticket_use(p_token_hash text, p_ip text)
returns table (ok boolean, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.order_tickets%rowtype;
  seen public.order_tickets%rowtype;
begin
  update public.order_tickets t
     set used_at = now()
   where t.token_hash = p_token_hash
     and t.ip = p_ip
     and t.used_at is null
     and t.expires_at > now()
  returning * into v;

  if v.token_hash is not null then
    return query select true, ''::text;
    return;
  end if;

  select * into seen from public.order_tickets t where t.token_hash = p_token_hash;
  if seen.token_hash is null then
    return query select false, 'unknown'::text;
  elsif seen.used_at is not null then
    return query select false, 'spent'::text;
  elsif seen.ip <> p_ip then
    return query select false, 'ip'::text;
  else
    return query select false, 'expired'::text;
  end if;
end $$;

revoke all on function public.order_ticket_use(text, text) from public;
grant execute on function public.order_ticket_use(text, text) to service_role;

-- A ticket that is never used is litter; a day is enough for any form.
create or replace function private.prune_order_tickets() returns void
language sql security definer set search_path = public, private as $$
  delete from public.order_tickets where issued_at < now() - interval '1 day';
$$;

-- The photo of an order is always "<order id>.jpg" -------------------------
alter table public.orders
  drop constraint if exists orders_photo_path_chk;
alter table public.orders
  add constraint orders_photo_path_chk check (
    photo_path is null or photo_path = id::text || '.jpg'
  );

-- Closing the doors the page used to walk through --------------------------
-- The public key no longer writes the table or the bucket: place-order does
-- both with the service role, after the ticket and the counters said yes.
drop policy if exists orders_anon_insert on public.orders;
revoke insert on table public.orders from anon;

drop policy if exists "id photos anon upload" on storage.objects;
