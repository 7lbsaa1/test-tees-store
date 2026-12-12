-- OVERPRINT — admin security
-- 1. Admins list: every policy and function below answers this list, so a second
--    admin is one row, not a code change.
-- 2. Lockout: five wrong passwords lock the account for 15 minutes; the next five
--    lock it for an hour. Never longer, never permanent.
-- 3. Devices: one row per successful sign-in, recorded server-side (the browser
--    cannot know its own IP). Only an admin holding an aal2 session (TOTP
--    verified) can read it.
-- 4. A session may read orders only while it has a live device row. A device row
--    is only written after the password step, so a session made some other way
--    (a magic link requested outside the page, a stolen token) reads nothing.
--    "Sign this device out" closes the row and access ends on the next request.

create extension if not exists pgcrypto;

-- Who may use the dashboard ------------------------------------------------
create table if not exists public.admins (
  email text primary key,
  added_at timestamptz not null default now(),
  constraint admins_email_chk check (email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[a-z]{2,}$')
);

insert into public.admins (email) values ('3moryashraf90@gmail.com')
on conflict (email) do nothing;

alter table public.admins enable row level security;
revoke all on table public.admins from anon, authenticated;
grant select, insert, update, delete on table public.admins to service_role;
-- No policy at all: not anon, not authenticated, only the service role.

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.admins a
    where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated, service_role;

-- Lockout state ------------------------------------------------------------
create table if not exists public.admin_lockouts (
  key text primary key,
  fail_count integer not null default 0,
  lock_level integer not null default 0,
  locked_until timestamptz,
  last_fail_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.admin_lockouts enable row level security;
revoke all on table public.admin_lockouts from anon, authenticated;
grant all on table public.admin_lockouts to service_role;

-- Records one failure. The first lock waits 15 minutes, every later one an hour.
create or replace function public.admin_fail(p_key text, p_limit integer)
returns table (fail_count integer, locked_until timestamptz, lock_level integer)
language plpgsql security definer set search_path = public
as $$
declare
  v public.admin_lockouts%rowtype;
begin
  insert into public.admin_lockouts (key) values (p_key) on conflict (key) do nothing;
  update public.admin_lockouts l
     set fail_count = l.fail_count + 1, last_fail_at = now(), updated_at = now()
   where l.key = p_key
   returning * into v;

  if v.fail_count >= p_limit then
    update public.admin_lockouts l
       set fail_count = 0,
           lock_level = l.lock_level + 1,
           locked_until = now() + make_interval(mins => case when l.lock_level = 0 then 15 else 60 end),
           updated_at = now()
     where l.key = p_key
     returning * into v;
  end if;

  return query select v.fail_count, v.locked_until, v.lock_level;
end $$;
revoke all on function public.admin_fail(text, integer) from public;
grant execute on function public.admin_fail(text, integer) to service_role;

create or replace function public.admin_clear(p_key text) returns void
language sql security definer set search_path = public
as $$
  update public.admin_lockouts
     set fail_count = 0, lock_level = 0, locked_until = null, updated_at = now()
   where key = p_key;
$$;
revoke all on function public.admin_clear(text) from public;
grant execute on function public.admin_clear(text) to service_role;

-- A password was accepted; the second step is still owed --------------------
create table if not exists public.admin_login_pending (
  email text primary key,
  started_at timestamptz not null default now(),
  otp_attempts integer not null default 0,
  otp_sent_count integer not null default 0,
  last_sent_at timestamptz
);
alter table public.admin_login_pending enable row level security;
revoke all on table public.admin_login_pending from anon, authenticated;
grant all on table public.admin_login_pending to service_role;

-- Devices ------------------------------------------------------------------
create table if not exists public.admin_devices (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  user_id uuid,
  session_id text not null unique,
  ip text,
  device text not null default 'desktop',
  browser text not null default '',
  os text not null default '',
  user_agent text not null default '',
  city text,
  region text,
  country text,
  country_code text,
  isp text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by text
);
create index if not exists admin_devices_created_idx on public.admin_devices (created_at desc);

alter table public.admin_devices enable row level security;
revoke all on table public.admin_devices from anon, authenticated;
grant select on table public.admin_devices to authenticated;
grant all on table public.admin_devices to service_role;

-- A session counts only while it is an admin session with a live device row.
create or replace function public.session_live() returns boolean
language sql stable security definer set search_path = public
as $$
  select public.is_admin()
    and coalesce(auth.jwt() ->> 'session_id', '') <> ''
    and exists (
      select 1 from public.admin_devices d
      where d.session_id = (auth.jwt() ->> 'session_id')
        and d.revoked_at is null
        and lower(d.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    );
$$;
revoke all on function public.session_live() from public;
grant execute on function public.session_live() to authenticated, service_role;

-- The devices view answers only a session that also passed the authenticator
-- app step.
create or replace function public.session_live_aal2() returns boolean
language sql stable security definer set search_path = public
as $$
  select public.session_live() and (auth.jwt() ->> 'aal') = 'aal2';
$$;
revoke all on function public.session_live_aal2() from public;
grant execute on function public.session_live_aal2() to authenticated, service_role;

drop policy if exists admin_devices_read on public.admin_devices;
create policy admin_devices_read on public.admin_devices
  for select to authenticated
  using (public.session_live_aal2());

-- Orders answer a live admin session, from any admin ------------------------
drop policy if exists orders_admin_select on public.orders;
create policy orders_admin_select on public.orders
  for select to authenticated
  using (public.session_live());

drop policy if exists orders_admin_update on public.orders;
create policy orders_admin_update on public.orders
  for update to authenticated
  using (public.session_live())
  with check (public.session_live());

drop policy if exists orders_admin_delete on public.orders;
create policy orders_admin_delete on public.orders
  for delete to authenticated
  using (public.session_live());

-- Left over from the first cut of this file: the device row is now the only
-- source of truth for "signed out".
drop table if exists public.admin_revoked_sessions;
