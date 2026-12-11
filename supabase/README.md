# Orders backend — Supabase

The store is a static site on GitHub Pages. Orders live in a Supabase Postgres
database; the shop's Telegram notification is sent by a Supabase Edge Function
the moment a row lands.

- Project: `overprint-orders` (ref `fnhlnxhmqufjwpqdeknv`), region Central EU (Frankfurt), free plan.
- Dashboard: https://supabase.com/dashboard/project/fnhlnxhmqufjwpqdeknv

## How an order flows

1. The buyer fills the checkout form. The page compresses the ID photo and uploads
   it to the private `id-photos` bucket with the public (anon) key.
2. The page inserts one row into `public.orders` with the same key.
3. A trigger on insert calls the `notify-order` Edge Function through `pg_net`.
4. The function sends the order to the shop's Telegram chat — with the photo as a
   photo message — then deletes the photo from the bucket and marks the row
   `telegram_status = 'sent'`.
5. `pg_cron` retries any order still `pending` after a few minutes (function down,
   network blip) and, once a day, snapshots the whole table into
   `private.orders_snapshots` (kept 60 days).

## Who can do what

| Role | orders | id-photos bucket |
| --- | --- | --- |
| `anon` (the public page) | INSERT only. No select, update or delete — enforced by GRANT *and* row level security. | upload only, no read, no list |
| `authenticated` with the owner email | select, update, delete (row level security checks the JWT email) | nothing |
| `service_role` (server only) | everything | everything |

Public signups are disabled on the project, so nobody can create an account that
would then hit the row level security check. The owner account is
`3moryashraf90@gmail.com` (password in the Instinct vault, entry "OVERPRINT admin login").

The buyer's tracking box calls `public.track_order(code)`, a `security definer`
function that returns the status and its two timestamps for one code and nothing
else — no name, phone, address or items.

## Files

- `migrations/0001_orders.sql` — table, constraints, triggers, RLS, tracking function, bucket.
- `migrations/0002_notify.sql` — Telegram trigger, retry, daily snapshot.
- `functions/notify-order/index.ts` — the Edge Function.
- `../scripts/backup-orders.sh` — `pg_dump` of the orders table.

## Secrets (Edge Function)

Set in the Supabase dashboard under Edge Functions → Secrets, never in this repo:

- `TELEGRAM_BOT_TOKEN` — bot `@teststore2026bot` (in the Instinct vault).
- `TELEGRAM_CHAT_ID` — the shop owner's chat id.
- `WEBHOOK_SECRET` — shared with the trigger; the function rejects any call without it.
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` — injected by Supabase automatically.

## Restoring

- Inside the database: `select payload from private.orders_snapshots order by taken_at desc limit 1;`
- Off-site: `SUPABASE_DB_URL='postgresql://...' ./scripts/backup-orders.sh`, then
  `gunzip -c overprint-orders-*.sql.gz | psql "$SUPABASE_DB_URL"`.
