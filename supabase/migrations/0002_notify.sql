-- Telegram notification wiring.
-- Fill these two rows with your project URL and the shared secret that is also
-- set as the notify-order function's WEBHOOK_SECRET:
--   insert into private.app_config(key, value) values
--     ('notify_url', 'https://<project-ref>.supabase.co/functions/v1/notify-order'),
--     ('notify_secret', '<WEBHOOK_SECRET>')
--     on conflict (key) do update set value = excluded.value;

create or replace function private.notify_order() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare
  v_url text;
  v_secret text;
begin
  select value into v_url from private.app_config where key = 'notify_url';
  select value into v_secret from private.app_config where key = 'notify_secret';
  if v_url is null or v_secret is null then
    return new;
  end if;
  perform net.http_post(
    url := v_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', v_secret),
    body := jsonb_build_object('type', 'INSERT', 'table', 'orders', 'record', to_jsonb(new)),
    timeout_milliseconds := 10000
  );
  return new;
end $$;

drop trigger if exists orders_notify on public.orders;
create trigger orders_notify after insert on public.orders
  for each row execute function private.notify_order();

-- Retry anything Telegram never confirmed (function down, network blip, photo race).
create or replace function private.retry_pending_notifications() returns void
language plpgsql security definer set search_path = public, private as $$
declare
  v_url text;
  v_secret text;
  r record;
begin
  select value into v_url from private.app_config where key = 'notify_url';
  select value into v_secret from private.app_config where key = 'notify_secret';
  if v_url is null or v_secret is null then
    return;
  end if;
  for r in
    select * from public.orders
    where telegram_status = 'pending'
      and created_at < now() - interval '3 minutes'
      and created_at > now() - interval '2 days'
    order by created_at
    limit 20
  loop
    perform net.http_post(
      url := v_url,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', v_secret),
      body := jsonb_build_object('type', 'RETRY', 'table', 'orders', 'record', to_jsonb(r)),
      timeout_milliseconds := 10000
    );
  end loop;
end $$;

-- Daily in-database snapshot of the orders table (belt and braces: pg_dump script in scripts/).
create table if not exists private.orders_snapshots (
  id bigserial primary key,
  taken_at timestamptz not null default now(),
  row_count integer not null,
  payload jsonb not null
);

create or replace function private.snapshot_orders() returns void
language sql security definer set search_path = public, private as $$
  insert into private.orders_snapshots (row_count, payload)
  select count(*), coalesce(jsonb_agg(to_jsonb(o)), '[]'::jsonb) from public.orders o;
  delete from private.orders_snapshots where taken_at < now() - interval '60 days';
$$;
