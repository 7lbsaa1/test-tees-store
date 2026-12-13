-- OVERPRINT — who gets throttled, and what a lock belongs to
--
-- Before this file the lockout counted wrong passwords against the *account*:
-- five wrong passwords from anywhere locked the owner out of his own dashboard
-- for fifteen minutes, then an hour. Anyone who knew the email (it is on the
-- page as a masked hint) could do that on purpose, from a single machine.
--
-- Now a lock belongs to the caller. An IP that keeps guessing gets locked; the
-- account only has a ceiling high enough that a real distributed attack is
-- what reaches it, and reaching it alerts the owner with a link that opens the
-- door without depending on the lock. Every lock expires by itself.
--
-- Request rate is counted per IP in a one-minute and a one-hour window. The
-- counters are rows, not memory, because an edge function is not one process.

create table if not exists public.admin_throttle (
  key text primary key,
  hit_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.admin_throttle enable row level security;
revoke all on table public.admin_throttle from anon, authenticated;
grant all on table public.admin_throttle to service_role;

-- One hit on one fixed window. When the window is over the next hit starts a
-- new one, so a limit always means "N per window", never a running total.
create or replace function public.admin_throttle_hit(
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
  v public.admin_throttle%rowtype;
begin
  insert into public.admin_throttle (key) values (p_key)
  on conflict (key) do nothing;

  update public.admin_throttle t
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

revoke all on function public.admin_throttle_hit(text, integer, integer) from public;
grant execute on function public.admin_throttle_hit(text, integer, integer) to service_role;

-- Both windows for one caller in a single round trip. The minute window is
-- checked first, so a burst is stopped before it spends the hour's budget.
create or replace function public.admin_rate_hit(
  p_ip text,
  p_per_minute integer,
  p_per_hour integer
)
returns table (allowed boolean, retry_after integer, scope text)
language plpgsql
security definer
set search_path = public
as $$
declare
  m record;
  h record;
begin
  select * into m from public.admin_throttle_hit('rl:' || p_ip || ':min', p_per_minute, 60);
  if not m.allowed then
    return query select false, m.retry_after, 'minute'::text;
    return;
  end if;

  select * into h from public.admin_throttle_hit('rl:' || p_ip || ':hour', p_per_hour, 3600);
  if not h.allowed then
    return query select false, h.retry_after, 'hour'::text;
    return;
  end if;

  return query select true, 0, ''::text;
end $$;

revoke all on function public.admin_rate_hit(text, integer, integer) from public;
grant execute on function public.admin_rate_hit(text, integer, integer) to service_role;

-- Failures only count inside a window, so a few typos spread over weeks never
-- add up to a lock. The lock itself keeps its 15-minute first step and its
-- one-hour repeat, and is never permanent.
drop function if exists public.admin_fail(text, integer);

create or replace function public.admin_fail(
  p_key text,
  p_limit integer,
  p_window_seconds integer default 3600
)
returns table (fail_count integer, locked_until timestamptz, lock_level integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.admin_lockouts%rowtype;
begin
  insert into public.admin_lockouts (key) values (p_key) on conflict (key) do nothing;

  update public.admin_lockouts l
     set fail_count = case
           when l.last_fail_at is null
             or l.last_fail_at < now() - make_interval(secs => p_window_seconds) then 1
           else l.fail_count + 1
         end,
         last_fail_at = now(),
         updated_at = now()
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

revoke all on function public.admin_fail(text, integer, integer) from public;
grant execute on function public.admin_fail(text, integer, integer) to service_role;

-- The signed way back in. The alert carries a random token; this table holds
-- only its SHA-256, an expiry and whether it was spent, so the link cannot be
-- replayed and a stolen table row does not open anything.
create table if not exists public.admin_unlock_links (
  token_hash text primary key,
  email text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists admin_unlock_links_email_idx on public.admin_unlock_links (email, created_at desc);

alter table public.admin_unlock_links enable row level security;
revoke all on table public.admin_unlock_links from anon, authenticated;
grant all on table public.admin_unlock_links to service_role;

-- Every alert the dashboard sends, so "was he told?" is a fact in the database
-- and not something to guess from a log line.
create table if not exists public.admin_alerts (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  ip text,
  kind text not null default 'account_ceiling',
  delivered boolean not null default false,
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists admin_alerts_created_idx on public.admin_alerts (created_at desc);

alter table public.admin_alerts enable row level security;
revoke all on table public.admin_alerts from anon, authenticated;
grant all on table public.admin_alerts to service_role;

-- Locks left by the old rule are dropped once: from here on the account key
-- only locks at the ceiling, and the owner must not inherit the old one.
delete from public.admin_lockouts where key like 'email:%' or key like 'ip:%';

-- Throttle rows are only useful while the window they count is open.
select cron.schedule(
  'admin-throttle-cleanup',
  '23 3 * * *',
  $$delete from public.admin_throttle where updated_at < now() - interval '2 days'$$
);
