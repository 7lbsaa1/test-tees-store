-- OVERPRINT — device names
--
-- The devices list used to say "أندرويد · Chrome · Android", which is not enough
-- to tell which phone is which when something looks wrong. The login page now
-- sends what the browser will give up about the machine (navigator.userAgentData
-- high-entropy values: model, platform, platformVersion, architecture), and the
-- edge function turns that plus the user agent into a name like
-- "SAMSUNG Galaxy A10", keeping the raw model code beside it.
--
-- label_source says where the name came from: 'client' (the decisive field came
-- from the page's own hints), 'ua' (user agent only) or 'approx' (nothing
-- usable). label_approx is what the page shows as "(تقريبي)".
--
-- Rows written before this change keep a null label and the page falls back to
-- the old wording, so nothing already recorded is rewritten.

alter table public.admin_devices
  add column if not exists label text,
  add column if not exists label_source text,
  add column if not exists label_approx boolean not null default true,
  add column if not exists brand text,
  add column if not exists model text,
  add column if not exists platform text,
  add column if not exists platform_version text,
  add column if not exists browser_version text,
  add column if not exists arch text,
  add column if not exists screen text;

comment on column public.admin_devices.label is
  'Friendly device name built from the client hints and the user agent (e.g. SAMSUNG Galaxy A10); null on rows recorded before 2026-12-12.';
comment on column public.admin_devices.label_source is
  'client = decisive field came from the page hints, ua = user agent only, approx = nothing usable.';
comment on column public.admin_devices.model is
  'Raw model code as reported by the device (SM-A105F, Pixel 7), never invented.';
