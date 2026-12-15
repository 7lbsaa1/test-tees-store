# Orders backend — Supabase

The store is a static site on GitHub Pages. Orders live in a Supabase Postgres
database; the shop's Telegram notification is sent by a Supabase Edge Function
the moment a row lands.

- Project: `overprint-orders` (ref `fnhlnxhmqufjwpqdeknv`), region Central EU (Frankfurt), free plan.
- Dashboard: https://supabase.com/dashboard/project/fnhlnxhmqufjwpqdeknv

## How an order flows

1. The buyer fills the checkout form. While the form is open the page asks
   `place-order` for a ticket (single use, tied to its IP, 15 minutes). The buyer
   sees nothing: no puzzle, no extra field, no extra step.
2. On submit the page compresses the ID photo (long edge 1600 px, JPEG 0.8,
   roughly 250 to 400 KB) and sends the order, the photo and the ticket to
   `place-order` in one request.
3. The function counts the request against the caller's IP, spends the ticket,
   checks the fields and the prices against its own catalog, uploads the photo
   to the private `id-photos` bucket and inserts the row with the service role.
   A request that skips the ticket, fills the hidden honeypot field, comes in a
   burst, or carries a total that is not the catalog's total gets an Arabic
   message and no row.
4. A trigger on insert calls the `notify-order` Edge Function through `pg_net`.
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
| `anon` (the public page) | nothing at all: no insert, no select, no update, no delete. Its only way to create an order is the `place-order` function. | no upload, no read, no list |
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
- `migrations/0003_admin_security.sql` — admins list, lockout state, devices, the row policies they gate.
- `migrations/0006_login_throttle.sql` — request rate per IP, IP-keyed lockout, the account ceiling, alert log.
- `migrations/0007_order_guard.sql` — tickets, the order counters, and the revokes that stopped the page writing the table and the bucket.
- `functions/place-order/index.ts` — the only door an order comes through: ticket, counters, honeypot, catalog prices, photo upload, insert.
- `functions/notify-order/index.ts` — sends the order and the photo to Telegram.
- `functions/admin-login/index.ts` — the dashboard's only door: two-step login, request rate per IP, IP-keyed lockout, the account ceiling and its alert.
- `functions/admin-photo/index.ts` — signed photo links for the signed-in owner, and photo deletion when an order is deleted.
- `../scripts/backup-orders.sh` — `pg_dump` of the orders table.
- `../scripts/csp-hashes.mjs` — rewrites the CSP hash of the inline script in `admin.html` (sign-in) and `panel.html` (dashboard), in the page's own meta tag and in `vercel.json` (`--check` fails when they are stale).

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

`functions/admin-login/index.ts` is the only door to the dashboard. It is
deployed with `verify_jwt` **off** because it runs before there is a session.

The pages are split so the door says nothing about the room:

- `admin.html` is the sign-in page. It carries the two-step form, the lockout
  and rate-limit messages and the device hints the server needs, and nothing
  else: no order code, no photo code, no devices screen, no authenticator
  code. Signing in (or arriving on the emailed link) hands this tab a session
  and moves it to `panel.html`.
- `panel.html` is the dashboard: orders, ID photos, PDF, devices behind the
  authenticator gate. Its own script is loaded by its own page, and the panel
  stays hidden until `session_live()` says the session is real; without one it
  sends the tab back to `admin.html`.
- Both pages are `noindex` and neither is linked from the storefront.

Anyone can still fetch `panel.html` and read its source, as they could read
the old `admin.html`: the split keeps the login page from advertising what is
behind it, and the data itself stays behind RLS plus a live device row.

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
- `unlock` takes the signed token from the alert link and lifts the locks
  described above. It is the one action that does not need a session.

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

### Throttling and locks (migration `0006_login_throttle.sql`)

A lock belongs to the caller, not to the owner. Before 0006 five wrong passwords
from anywhere locked the account, so anyone who knew the email could shut the
dashboard for the owner from a single machine.

- **Requests per IP.** Every POST is counted per IP in a one-minute and a
  one-hour window (`public.admin_rate_hit`). Over the limit answers `429` with a
  `Retry-After` header and an Arabic message; the page counts the wait down on
  the button. Twelve a minute and sixty an hour by default, which a person never
  reaches: a sign-in is two requests.
- **A wrong password locks the network that sent it.** Five wrong passwords from
  one IP lock that IP for 15 minutes (`ip:<ip>` key), then an hour if it keeps
  going. A correct password from another IP is unaffected.
- **The account has a ceiling, not a tripwire.** Sixty wrong passwords for the
  admin email inside the hour, from any mix of IPs (`email:<email>` key), lock
  the account for 15 minutes. That is twelve already-locked IPs: only a
  distributed attack reaches it, and the count resets with the hour so ordinary
  typos never add up.
- **Reaching the ceiling tells the owner.** `admin-login` sends a Telegram
  message through the shop's bot with the IP that tripped it and a signed
  unlock link, and records the attempt in `public.admin_alerts`
  (`delivered`, `detail`). One alert per account per hour.
- **The way back in does not depend on the lock.** The link carries an
  HMAC-signed token (`email|expiry`, signed with the service key, valid 24
  hours). Opening it on `/admin.html?unlock=…` calls the `unlock` action, which
  clears the account lock and the lock on the network it was opened from. Every
  lock also expires by itself.

All the numbers live in one `LIMITS` block at the top of
`functions/admin-login/index.ts`. Clearing a lock by hand:
`delete from public.admin_lockouts where key like 'email:%' or key like 'ip:%';`

A second admin is one row: `insert into public.admins (email) values ('someone@example.com');`

## The order form's guard (migration `0007_order_guard.sql`)

Before 0007 the page wrote `public.orders` and the `id-photos` bucket with the
anon key that ships inside `checkout.js`. Anyone who read the page could repeat
that request with `curl`: six scripted inserts in one second made six orders and
six Telegram messages, and the bucket took anonymous uploads the same way. The
page cannot do either any more.

An order now needs three things, none of which a buyer notices:

- **A ticket.** `place-order` with `action: "ticket"` answers a random token,
  stores only its SHA-256 (`public.order_tickets`), and ties it to the caller's
  IP for 15 minutes. It is spent by the order that uses it, in one atomic
  update, so two requests cannot share one. The page asks for it when the form
  opens and again only if that one expired.
- **Room in the counters.** `public.order_rate_hit` counts tickets and orders
  per IP in a minute, an hour and a day window, and orders per phone number in
  an hour. Over the limit answers `429` with `Retry-After` and an Arabic
  message; the counters are rows, not memory, because an edge function is not
  one process.
- **A real form.** A field a person cannot see (`opck-site`) must stay empty,
  and the total must equal the catalog total in `place-order`, so a scripted
  order for 1 ج.م is refused instead of stored.

All the numbers live in one `LIMITS` block at the top of
`functions/place-order/index.ts`. Resetting the counters:
`delete from public.order_throttle;` — every window also expires by itself, and
tickets older than a day are deleted by `private.prune_order_tickets()`.

**Prices live in two files.** `checkout.js` shows them, `place-order` decides
them. Changing a price means changing both; if they disagree the buyer is told
السعر اتغير and asked to reload, rather than an order going in at a price the
shop did not set.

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
