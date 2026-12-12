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
   photo message — marks the row `telegram_status = 'sent'`, and leaves the photo
   in the bucket.
5. The admin page asks the `admin-photo` Edge Function for a five-minute signed
   link to each photo and shows it as a thumbnail under the order; clicking it
   opens the full-size image. The owner is the only one who can get a link.
5. `pg_cron` retries any order still `pending` after a few minutes (function down,
   network blip) and, once a day, snapshots the whole table into
   `private.orders_snapshots` (kept 60 days).

## Who can do what

| Role | orders | id-photos bucket |
| --- | --- | --- |
| `anon` (the public page) | INSERT only. No select, update or delete — enforced by GRANT *and* row level security. | upload only, no read, no list |
| `authenticated` with the owner email | select, update, delete (row level security checks the JWT email) | no direct read either: the owner goes through the `admin-photo` function, which returns a signed link that dies after 5 minutes |
| `service_role` (server only) | everything | everything |

`admin-photo` answers two page origins, GitHub Pages and the Vercel mirror
(`https://test-tees-store.vercel.app`); a page on any other origin gets a CORS
answer the browser throws away, which shows up as `Failed to fetch`.

The bucket has no read policy for anyone. That is deliberate: an ID photo is not
something a public key, or even a signed-in session, should be able to fetch
directly. `admin-photo` verifies the caller's JWT against the auth server and
only answers `3moryashraf90@gmail.com` (override with the `ADMIN_EMAIL` secret).

Public signups are disabled on the project, so nobody can create an account that
would then hit the row level security check. The owner account is
`3moryashraf90@gmail.com` (password in the Instinct vault, entry "OVERPRINT admin login").

The buyer's tracking box calls `public.track_order(code)`, a `security definer`
function that returns the status and its two timestamps for one code and nothing
else — no name, phone, address or items.

## Files

- `migrations/0001_orders.sql` — table, constraints, triggers, RLS, tracking function, bucket.
- `migrations/0002_notify.sql` — Telegram trigger, retry, daily snapshot.
- `functions/notify-order/index.ts` — sends the order and the photo to Telegram.
- `functions/admin-photo/index.ts` — signed photo links for the signed-in owner, and photo deletion when an order is deleted.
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

## Admin login (two steps)

`functions/admin-login/index.ts` is the only door to `/admin.html`. It is
deployed with `verify_jwt` **off** because it runs before there is a session.

- `start` takes email + password, counts wrong passwords itself (so the lockout
  cannot be skipped by calling the auth server directly), throws away the
  session the password creates, and sends the second step to the email on
  `public.admins`.
- `verify` takes the one-time code, `attach` accepts the session an emailed
  sign-in link brings back. Both write the device row, and only a session with
  a live device row may read orders.
- `revoke` closes one device row from the devices view, which needs an `aal2`
  session (authenticator app code).
- `delete_device` drops a row that is already closed, so the list does not keep
  every old phone for ever. Same `aal2` gate; an open row must be closed first,
  and the device you are using cannot be deleted.

### Device names

The devices view has to say which machine is which, so the login page sends what
the browser will give up about it (`navigator.userAgentData.getHighEntropyValues`
for model, platform and platformVersion; the user agent as the fallback) and
`admin-login` turns that into a name: `SAMSUNG Galaxy A10`, `Google Pixel 7`,
`iPhone · iOS 17.2`, `Mac · macOS 14.2 · Apple Silicon`, `Windows PC · 11`.

- The label is built on the server from what the client sent; the server does
  not invent it. A hint the user agent contradicts is dropped, and a name built
  from the user agent alone is stored with `label_approx` and shown as
  `(تقريبي)`. The raw model code is kept beside the name (`SM-A105F`), so a
  wrong name can be checked against the real code.
- Samsung codes map to their marketing names in `index.ts`
  (`SM-A105F` → Galaxy A10); an unmapped code shows as `SAMSUNG SM-A065F`.
- Rows recorded before this change keep a null label and the page falls back to
  the old wording; nothing already stored is rewritten.
- `node scripts/device-label-test.mjs` runs the label rules over sample user
  agents and `userAgentData` payloads (Samsung Android, iPhone, iPad, Mac,
  Windows, the reduced Chrome-on-Android user agent, and a client that lies
  about its platform). The rules live in the edge function, so the script
  slices that block out rather than keeping a second copy.

### When the browser will not name the phone

Chrome on Android answers the model code through
`getHighEntropyValues(["model"])` even though its user agent says only
`Android 10; K`. Two other cases cannot be named that way, and a row now says
which one it is instead of a bare `(تقريبي)`:

- **An app's own browser window.** Telegram, Facebook, Instagram, WhatsApp and
  any Android WebView hand over a user agent with no model and an empty model
  hint. `admin-login` reads the app from the user agent (`; wv`, `FBAN`,
  `Instagram`, `WhatsApp`, `Telegram`, …) and from the `Sec-CH-UA` brands: an
  Android browser carries the `Google Chrome` brand, an app's window carries
  `Chromium` alone. The row shows the app's name (`Android 14 · تيليجرام`) and
  the page says to open the link in Chrome.
- **Android with no model at all.** The row reads `Android 16` and the page
  explains that the browser did not give a model.

`admin_devices` keeps `inapp`, `inapp_name`, `webview`, `model_hidden` and a
sanitized `hints` snapshot (what the page actually sent), so a row that could
not be named can be explained from the device's own report rather than guessed
at. Migration `0005_device_inapp.sql` adds them; rows recorded before it keep
nulls and read as they did.

Five wrong passwords lock the account for 15 minutes; the next five lock it for
an hour. Unlocking early: `delete from public.admin_lockouts where key like 'email:%';`

A second admin is one row: `insert into public.admins (email) values ('someone@example.com');`

## Email (the second login step)

The project sends through **Gmail SMTP** as `3moryashraf90@gmail.com`
(`smtp.gmail.com:465`, an app password from that Google account). That is what
makes the second step a real 6-digit code: the free tier's built-in mailer
cannot have its template edited, and caps at two emails an hour.

Template: Auth → Emails → Magic Link, subject `كود الدخول — OVERPRINT`, body
carries `{{ .Token }}`, code length 6, expiry 15 minutes.

If the Google account's app password is ever revoked, mail stops and the page
says "مش قادرين نبعت الكود دلوقتي". Fix: create a new app password and update
`smtp_pass` in the project's auth settings.
