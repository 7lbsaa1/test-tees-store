-- OVERPRINT — what a device row says when the model is not available
--
-- Some browser windows never name the phone: Telegram, Facebook, Instagram,
-- WhatsApp and any Android WebView hand over a user agent that says "Android"
-- and nothing else, and the model client hint comes back empty. A row that then
-- reads "Android (تقريبي)" tells the shop nothing at sign-in time, which is
-- exactly when a strange device matters.
--
-- So a row now keeps three more facts:
--   inapp       which app's browser window this is (telegram, facebook, ... ,
--               webview), read from the user agent the request really carried.
--   inapp_name  that app's name in Arabic, ready for the page to show.
--   webview     true when it is an app window rather than a real browser.
--   model_hidden true when the platform is Android and no model code arrived,
--               so the page can say why and point at Chrome instead of leaving
--               a bare "(تقريبي)".
--   hints       the sanitized hint payload the page sent, kept for diagnosis:
--               a row that could not be named can then be explained from what
--               the device actually reported, not guessed at.
--
-- Rows written before this keep nulls and read exactly as they did.

alter table public.admin_devices
  add column if not exists inapp text,
  add column if not exists inapp_name text,
  add column if not exists webview boolean not null default false,
  add column if not exists model_hidden boolean not null default false,
  add column if not exists hints jsonb;

comment on column public.admin_devices.inapp is
  'App whose in-app browser window signed in (telegram, facebook, instagram, whatsapp, webview, ...); null for a real browser.';
comment on column public.admin_devices.model_hidden is
  'Android sign-in where the browser gave no model code, so the name cannot be more precise than the system version.';
comment on column public.admin_devices.hints is
  'Sanitized userAgentData payload the page sent with the login, for explaining a row that could not be named.';
