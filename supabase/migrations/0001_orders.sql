-- OVERPRINT — orders backend (Supabase)
-- Anonymous visitors may only INSERT an order. They cannot read, update or delete anything.
-- The shop owner signs in to admin.html with an email/password account and reads through RLS.

create extension if not exists pgcrypto;
create extension if not exists pg_net;

create schema if not exists private;
revoke all on schema private from public;
do $$ begin
  execute 'revoke all on schema private from anon, authenticated';
exception when undefined_object then null; end $$;

create table if not exists private.app_config (
  key text primary key,
  value text not null
);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  ref text not null,
  status text not null default 'new',
  status_history jsonb not null default '[]'::jsonb,
  status_updated_at timestamptz,
  customer_name text not null,
  customer_phone text not null,
  customer_city text not null,
  customer_address text not null,
  customer_notes text not null default '',
  items jsonb not null,
  subtotal integer not null,
  total integer not null,
  source text not null default 'test-tees-store',
  photo_path text,
  telegram_status text not null default 'pending',
  telegram_sent_at timestamptz,
  telegram_message_id bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint orders_ref_fmt check (ref ~ '^[A-Z0-9]{6}$'),
  constraint orders_status_chk check (status in ('new','prepared','shipping','delivered')),
  constraint orders_phone_chk check (customer_phone ~ '^01[0125][0-9]{8}$'),
  constraint orders_name_chk check (char_length(customer_name) between 3 and 80),
  constraint orders_city_chk check (char_length(customer_city) between 2 and 40),
  constraint orders_address_chk check (char_length(customer_address) between 10 and 400),
  constraint orders_notes_chk check (char_length(customer_notes) <= 300),
  constraint orders_total_chk check (total > 0 and total <= 200000 and subtotal = total),
  constraint orders_items_chk check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 15),
  constraint orders_telegram_chk check (telegram_status in ('pending','sent','failed','skipped'))
);
create unique index if not exists orders_ref_key on public.orders (ref);
create index if not exists orders_created_idx on public.orders (created_at desc);
create index if not exists orders_telegram_idx on public.orders (telegram_status) where telegram_status = 'pending';

-- The order code the buyer gets is six characters; the client may send one, otherwise we make it.
create or replace function private.new_ref() returns text language sql volatile as $$
  select string_agg(substr('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', (floor(random()*36)::int)+1, 1), '')
  from generate_series(1,6);
$$;

create or replace function private.orders_before_insert() returns trigger language plpgsql as $$
begin
  if new.ref is null or new.ref = '' then
    new.ref := private.new_ref();
  end if;
  new.ref := upper(new.ref);
  -- Fields the shop's dashboard owns; a browser cannot set them on insert.
  new.status := 'new';
  new.status_history := '[]'::jsonb;
  new.status_updated_at := null;
  new.telegram_status := 'pending';
  new.telegram_sent_at := null;
  new.telegram_message_id := null;
  new.created_at := now();
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists orders_before_insert on public.orders;
create trigger orders_before_insert before insert on public.orders
  for each row execute function private.orders_before_insert();

create or replace function private.orders_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists orders_touch on public.orders;
create trigger orders_touch before update on public.orders
  for each row execute function private.orders_touch();

-- Row level security -------------------------------------------------------
alter table public.orders enable row level security;
revoke all on table public.orders from anon;
revoke all on table public.orders from authenticated;
grant insert on table public.orders to anon;
grant select, update, delete on table public.orders to authenticated;
-- The Edge Function and the dashboard use the service role; it bypasses RLS.
grant select, insert, update, delete on table public.orders to service_role;

drop policy if exists orders_anon_insert on public.orders;
create policy orders_anon_insert on public.orders
  for insert to anon with check (true);

drop policy if exists orders_admin_select on public.orders;
create policy orders_admin_select on public.orders
  for select to authenticated
  using ((auth.jwt() ->> 'email') = '3moryashraf90@gmail.com');

drop policy if exists orders_admin_update on public.orders;
create policy orders_admin_update on public.orders
  for update to authenticated
  using ((auth.jwt() ->> 'email') = '3moryashraf90@gmail.com')
  with check ((auth.jwt() ->> 'email') = '3moryashraf90@gmail.com');

drop policy if exists orders_admin_delete on public.orders;
create policy orders_admin_delete on public.orders
  for delete to authenticated
  using ((auth.jwt() ->> 'email') = '3moryashraf90@gmail.com');

-- Buyer tracking: returns only the status and its times for one code --------
create or replace function public.track_order(p_code text)
returns table (status text, created_at timestamptz, updated_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select o.status, o.created_at, o.updated_at
  from public.orders o
  where o.ref = upper(trim(both from p_code))
  limit 1;
$$;
revoke all on function public.track_order(text) from public;
grant execute on function public.track_order(text) to anon, authenticated;

-- Keep-alive ping -----------------------------------------------------------
create or replace function public.ping() returns timestamptz
language sql stable as $$ select now(); $$;
grant execute on function public.ping() to anon, authenticated;

-- ID photo bucket: anon may upload, nobody anonymous may read ----------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('id-photos', 'id-photos', false, 5242880, array['image/jpeg'])
on conflict (id) do update
  set public = false, file_size_limit = 5242880, allowed_mime_types = array['image/jpeg'];

drop policy if exists "id photos anon upload" on storage.objects;
create policy "id photos anon upload" on storage.objects
  for insert to anon with check (bucket_id = 'id-photos');
