// Supabase Edge Function: admin-login
// The dashboard's login is two steps, and this function is the only door.
//
//   start  : email + password. Wrong passwords are counted here, so the lockout
//            cannot be skipped by calling the auth server directly. A correct
//            password does NOT return a session: the one it creates is thrown
//            away, and the second step is sent to the email on the admins list.
//   verify : the emailed one-time code (used when the project has custom SMTP,
//            so the mail carries a code).
//   attach : the second step when the mail carried a sign-in link instead. The
//            page arrives holding a session, and this records the device and
//            opens access. It refuses unless the password step just happened.
//   revoke : signs one device out (called from the TOTP-gated devices view).
//   delete_device : drops a signed-out device's row for good, so the list does
//            not keep growing with old phones.
//   unlock : opens the door with the signed link sent when the account ceiling
//            was reached, so a lock never depends on itself to be lifted.
//
// Nothing that throttles a login is decided per account alone. Requests are
// counted per IP (minute and hour), a wrong password locks the IP that sent
// it, and the account key only locks at a ceiling a real distributed attack is
// what reaches. Every number lives in LIMITS below.
//
// Every row is named from what the device itself reports (see the device-label
// block below): the model code the browser gives up, the app whose browser
// window it is when that window hides the model, and the system version when
// there is nothing better.
//
// The service role key stays here. The browser only ever holds the anon key.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const ALLOWED_ORIGINS = [
  "https://7lbsaa1.github.io",
  "https://test-tees-store.vercel.app",
];

// ---- login limits: every number that throttles a login lives here ----
const LIMITS = {
  // Requests from one IP, all actions together. A person signing in sends two
  // (password, code); a phone that retries sends three or four.
  requestsPerMinute: 12,
  requestsPerHour: 60,
  // Wrong passwords from one IP before that IP is locked. Five is one honest
  // run of typos; a guesser gets nowhere near the account with five.
  wrongPasswordsPerIp: 5,
  // Wrong passwords for the admin email from any IPs inside the hour. Sixty is
  // twelve locked IPs: only a distributed attack reaches it, and a few typos a
  // month never add up because the count resets with the window.
  wrongPasswordsPerAccount: 60,
  failWindowMinutes: 60,
  // One alert per account per hour, however often the ceiling is hit.
  alertRepeatMinutes: 60,
  // How long the signed unlock link stays usable.
  unlockHours: 24,
};

const OTP_TRIES = 5;           // wrong codes before the pending login dies
const OTP_SENDS = 5;           // codes per 15 minutes
const PENDING_MINUTES = 20;    // how long a started login may wait for its code
const ADMIN_PAGE = "https://test-tees-store.vercel.app/admin.html";

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : "null";
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

const json = (body: unknown, status = 200, req: Request, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      // Best effort: a browser that honours this sends the same facts as
      // headers on its next call to this function.
      "accept-ch": "Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version",
      ...corsHeaders(req),
      ...extra,
    },
  });

const svc = (path: string, init: RequestInit = {}) =>
  fetch(`${SUPABASE_URL}${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      ...(init.headers ?? {}),
    },
  });

const rpc = async (fn: string, args: Record<string, unknown>) => {
  const res = await svc(`/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, body };
};

// ---------- helpers ----------

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;

function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") ?? "";
  const first = xff.split(",")[0].trim();
  if (first) return first;
  return req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? "";
}

function isPrivateIp(ip: string): boolean {
  return (
    !ip ||
    ip === "::1" ||
    ip.startsWith("127.") ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith("fc") ||
    ip.startsWith("fd") ||
    ip.startsWith("fe80")
  );
}

// ---------- device names ----------
// ==== device-label:start ====
// The devices list has to name the machine, so this block turns what the page
// sent (navigator.userAgentData and its high-entropy values) plus the user
// agent into a label like "SAMSUNG Galaxy A10". Plain JS with no runtime APIs,
// because scripts/device-label-test.mjs slices this block out and runs it under
// node. Nothing is guessed on the server: a hint the user agent contradicts is
// dropped, and a label built from the user agent alone says it is approximate.

// Samsung model codes, keyed by the first seven characters (the letters after
// that are the market variant: SM-A105F, SM-A105G, SM-A105M are all the A10).
const SAMSUNG_MODELS = {
  "SM-A105": "Galaxy A10",
  "SM-A115": "Galaxy A11",
  "SM-A125": "Galaxy A12",
  "SM-A135": "Galaxy A13",
  "SM-A145": "Galaxy A14",
  "SM-A155": "Galaxy A15",
  "SM-A165": "Galaxy A16",
  "SM-A205": "Galaxy A20",
  "SM-A207": "Galaxy A20s",
  "SM-A217": "Galaxy A21s",
  "SM-A225": "Galaxy A22",
  "SM-A226": "Galaxy A22 5G",
  "SM-A235": "Galaxy A23",
  "SM-A236": "Galaxy A23 5G",
  "SM-A245": "Galaxy A24",
  "SM-A255": "Galaxy A25",
  "SM-A305": "Galaxy A30",
  "SM-A307": "Galaxy A30s",
  "SM-A315": "Galaxy A31",
  "SM-A325": "Galaxy A32",
  "SM-A326": "Galaxy A32 5G",
  "SM-A335": "Galaxy A33",
  "SM-A346": "Galaxy A34",
  "SM-A356": "Galaxy A35",
  "SM-A505": "Galaxy A50",
  "SM-A507": "Galaxy A50s",
  "SM-A515": "Galaxy A51",
  "SM-A516": "Galaxy A51 5G",
  "SM-A525": "Galaxy A52",
  "SM-A526": "Galaxy A52 5G",
  "SM-A528": "Galaxy A52s",
  "SM-A536": "Galaxy A53",
  "SM-A546": "Galaxy A54",
  "SM-A556": "Galaxy A55",
  "SM-A705": "Galaxy A70",
  "SM-A707": "Galaxy A70s",
  "SM-A715": "Galaxy A71",
  "SM-A716": "Galaxy A71 5G",
  "SM-A725": "Galaxy A72",
  "SM-A736": "Galaxy A73",
  "SM-F700": "Galaxy Z Flip",
  "SM-F707": "Galaxy Z Flip 5G",
  "SM-F711": "Galaxy Z Flip3",
  "SM-F721": "Galaxy Z Flip4",
  "SM-F731": "Galaxy Z Flip5",
  "SM-F741": "Galaxy Z Flip6",
  "SM-F900": "Galaxy Fold",
  "SM-F916": "Galaxy Z Fold2",
  "SM-F926": "Galaxy Z Fold3",
  "SM-F936": "Galaxy Z Fold4",
  "SM-F946": "Galaxy Z Fold5",
  "SM-F956": "Galaxy Z Fold6",
  "SM-G780": "Galaxy S20 FE",
  "SM-G781": "Galaxy S20 FE 5G",
  "SM-G950": "Galaxy S8",
  "SM-G955": "Galaxy S8+",
  "SM-G960": "Galaxy S9",
  "SM-G965": "Galaxy S9+",
  "SM-G970": "Galaxy S10e",
  "SM-G973": "Galaxy S10",
  "SM-G975": "Galaxy S10+",
  "SM-G980": "Galaxy S20",
  "SM-G981": "Galaxy S20 5G",
  "SM-G985": "Galaxy S20+",
  "SM-G986": "Galaxy S20+ 5G",
  "SM-G988": "Galaxy S20 Ultra",
  "SM-G991": "Galaxy S21",
  "SM-G996": "Galaxy S21+",
  "SM-G998": "Galaxy S21 Ultra",
  "SM-M105": "Galaxy M10",
  "SM-M205": "Galaxy M20",
  "SM-M305": "Galaxy M30",
  "SM-M315": "Galaxy M31",
  "SM-M325": "Galaxy M32",
  "SM-M515": "Galaxy M51",
  "SM-N950": "Galaxy Note8",
  "SM-N960": "Galaxy Note9",
  "SM-N970": "Galaxy Note10",
  "SM-N975": "Galaxy Note10+",
  "SM-N980": "Galaxy Note20",
  "SM-N986": "Galaxy Note20 Ultra",
  "SM-S901": "Galaxy S22",
  "SM-S906": "Galaxy S22+",
  "SM-S908": "Galaxy S22 Ultra",
  "SM-S911": "Galaxy S23",
  "SM-S916": "Galaxy S23+",
  "SM-S918": "Galaxy S23 Ultra",
  "SM-S921": "Galaxy S24",
  "SM-S926": "Galaxy S24+",
  "SM-S928": "Galaxy S24 Ultra",
  "SM-S931": "Galaxy S25",
  "SM-S936": "Galaxy S25+",
  "SM-S938": "Galaxy S25 Ultra",
};

// Android makers name their phones in codes. The brand is only a prefix on the
// label; the model code itself is always kept beside it.
const DEVICE_BRANDS = [
  [/^SM-[A-Z0-9]/, "SAMSUNG"],
  [/^(GT-|SCH-|SGH-)/, "SAMSUNG"],
  [/^Pixel/, "Google"],
  [/^(Redmi|POCO|Mi |MI )/i, "Xiaomi"],
  [/^(M|2)\d{3}[A-Z0-9]{4,}$/, "Xiaomi"],
  [/^CPH\d/, "OPPO"],
  [/^RMX\d/, "realme"],
  [/^V\d{4}/, "vivo"],
  [/^(ONEPLUS|IN\d{4}|LE\d{4}|NE\d{4})/, "OnePlus"],
  [/^(XT\d|Moto)/i, "Motorola"],
  [/^(ANE|ELS|ELE|VOG|CLT|JNY|MAR|NOH|NOP|LIO|LNA)-/, "HUAWEI"],
  [/^HUAWEI/i, "HUAWEI"],
  [/^Infinix/i, "Infinix"],
  [/^TECNO/i, "TECNO"],
  [/^itel/i, "itel"],
  [/^Nokia/i, "Nokia"],
  [/^(Sony|XQ-)/i, "Sony"],
  [/^ASUS/i, "ASUS"],
];

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// A model is shown on the page, so only plain characters get through. The
// letters and digits are not limited to Latin ones: one odd character in a
// maker's own name must not throw away the only real name we have.
function cleanModel(value) {
  const raw = cleanText(value, 48);
  // Markup or an attribute-shaped string is not a model name.
  if (!raw || /[<>"'=&]/.test(raw)) return "";
  const v = raw.replace(/[^\p{L}\p{N} ._+()\/-]/gu, "").trim();
  return /[\p{L}\p{N}]/u.test(v) ? v : "";
}

// Whatever the page sends is input, not fact: keep the few fields we use, cap
// their length, and drop anything that is not a string or a small number.
function cleanHints(raw) {
  const h = raw && typeof raw === "object" ? raw : {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const screen = cleanText(h.screen, 12);
  return {
    model: cleanModel(h.model),
    platform: cleanText(h.platform, 24),
    platformVersion: cleanText(h.platformVersion, 24).replace(/[^0-9.]/g, ""),
    architecture: cleanText(h.architecture, 16).toLowerCase(),
    bitness: cleanText(h.bitness, 8),
    brands: cleanText(h.brands, 120),
    screen: /^\d{2,5}x\d{2,5}$/.test(screen) ? screen : "",
    formFactors: cleanText((Array.isArray(h.formFactors) ? h.formFactors.join(",") : h.formFactors), 24),
    referrer: cleanText(h.referrer, 200),
    tz: cleanText(h.tz, 40),
    lang: cleanText(h.lang, 12),
    touch: Math.min(10, Math.max(0, num(h.touch))),
  };
}

function hintFamily(platform) {
  const p = String(platform || "").toLowerCase();
  if (!p) return "";
  if (p === "android") return "android";
  if (p === "ios") return "ios";
  if (p === "macos" || p === "mac os x") return "macos";
  if (p === "windows") return "windows";
  if (p.indexOf("chrome") === 0) return "chromeos";
  if (p === "linux") return "linux";
  return "";
}

// iPadOS asks for the desktop site by calling itself a Mac, so the only honest
// signal is a Mac user agent on a screen that reports more than one touch point.
function uaFamily(ua, touch) {
  const s = String(ua || "").toLowerCase();
  if (!s) return "other";
  if (s.indexOf("android") >= 0) return "android";
  if (/iphone|ipod/.test(s)) return "ios";
  if (/ipad/.test(s)) return "ipados";
  if (/macintosh|mac os x/.test(s)) return touch > 1 ? "ipados" : "macos";
  if (/windows nt/.test(s)) return "windows";
  if (/cros/.test(s)) return "chromeos";
  if (/linux|x11/.test(s)) return "linux";
  return "other";
}

function uaVersion(ua, family) {
  const s = String(ua || "");
  let m;
  if (family === "android") {
    m = s.match(/android\s+(\d+(?:\.\d+)?)/i);
    return m ? m[1] : "";
  }
  if (family === "ios" || family === "ipados") {
    m = s.match(/(?:OS|CPU OS)\s+(\d+)[._](\d+)/i);
    if (m) return m[1] + "." + m[2];
    // An iPad asking for the desktop site carries no iOS version, but Safari's
    // own version moves with it (Version/17.2 on iOS 17.2).
    m = s.match(/Version\/(\d+)[._](\d+)/i);
    return m ? m[1] + "." + m[2] : "";
  }
  if (family === "macos") {
    // Chrome and Safari freeze this at 10_15_7, so it is only useful when a
    // hint gives the real version.
    m = s.match(/mac os x\s+(\d+)[._](\d+)/i);
    return m ? m[1] + "." + m[2] : "";
  }
  if (family === "windows") {
    m = s.match(/windows nt\s+(\d+\.\d+)/i);
    return m ? m[1] : "";
  }
  return "";
}

function uaBrowser(ua) {
  const s = String(ua || "");
  const pick = (re, name) => {
    const m = s.match(re);
    return m ? { name: name, version: String(m[1] || "").split(".")[0] } : null;
  };
  return (
    pick(/Edg(?:A|iOS)?\/([\d.]+)/i, "Edge") ||
    pick(/OPR\/([\d.]+)/i, "Opera") ||
    pick(/SamsungBrowser\/([\d.]+)/i, "Samsung Internet") ||
    pick(/FxiOS\/([\d.]+)/i, "Firefox") ||
    pick(/Firefox\/([\d.]+)/i, "Firefox") ||
    pick(/CriOS\/([\d.]+)/i, "Chrome") ||
    pick(/Chrome\/([\d.]+)/i, "Chrome") ||
    pick(/Version\/([\d.]+)[^)]*Safari/i, "Safari") ||
    { name: "", version: "" }
  );
}

// "(Linux; Android 10; SM-A105F Build/QP1A...)" -> "SM-A105F"
function androidModelFromUA(ua) {
  const m = String(ua || "").match(/android\s+[\d.]+[^;)]*;\s*([^;)]+)/i);
  if (!m) return "";
  const v = m[1].replace(/\s+build\/.*$/i, "").trim();
  if (/^(wv|mobile|tablet|en-us|en|ar|xx|k)$/i.test(v)) return "";
  if (/^[a-z]{2}([-_][a-z]{2})?$/i.test(v)) return "";
  return cleanModel(v);
}

function brandOf(model) {
  const v = String(model || "");
  for (let i = 0; i < DEVICE_BRANDS.length; i++) {
    if (DEVICE_BRANDS[i][0].test(v)) return DEVICE_BRANDS[i][1];
  }
  return "";
}

// realme's code says nothing on its own. Only codes confirmed against the
// maker's own model numbers are mapped here; every other code keeps its code.
const REALME_MODELS = {
  RMX3840: "12 Pro+ 5G",
  RMX3842: "12 Pro 5G",
};

function realmeName(model) {
  return REALME_MODELS[String(model || "").toUpperCase()] || "";
}

function samsungName(model) {
  const code = String(model || "").toUpperCase();
  if (code.indexOf("SM-") !== 0) return "";
  return SAMSUNG_MODELS[code.slice(0, 7)] || "";
}

function androidLabel(model) {
  const raw = String(model || "").trim();
  if (!raw) return { label: "", brand: "" };
  const brand = brandOf(raw);
  const nice = samsungName(raw);
  if (nice) return { label: (brand || "SAMSUNG") + " " + nice, brand: brand || "SAMSUNG" };
  const realme = brand === "realme" ? realmeName(raw) : "";
  if (realme) return { label: "realme " + realme, brand: "realme" };
  if (brand && raw.toLowerCase().indexOf(brand.toLowerCase()) < 0) {
    return { label: brand + " " + raw, brand: brand };
  }
  return { label: raw, brand: brand };
}

function shortVersion(v) {
  const s = String(v || "");
  if (!s) return "";
  const parts = s.split(".");
  return parts.length > 1 ? parts[0] + "." + parts[1] : parts[0];
}

// Android versions are whole numbers ("13.0.0" from the hints is Android 13).
function androidVersion(v) {
  const s = String(v || "");
  if (!s) return "";
  const parts = s.split(".");
  if (parts.length < 2 || Number(parts[1]) === 0) return parts[0];
  return parts[0] + "." + parts[1];
}

// Windows 11 is the same "Windows NT 10.0" in the user agent; the hint's
// platformVersion is what tells them apart (13 and up is 11).
function windowsVersion(ver, ua) {
  const major = parseInt(String(ver || ""), 10);
  if (major >= 13) return "11";
  if (/windows nt\s+10\.0/i.test(String(ua || ""))) return "10";
  return shortVersion(ver);
}

// An app's own browser window hides the phone model on purpose: it hands over a
// user agent that names no device, and the app's name is then the most useful
// thing the row can say. These are the tokens the apps put in the user agent.
const IN_APP = [
  [/telegram/i, "telegram", "تيليجرام"],
  [/(fbav|fban|fb_iab|fb4a)/i, "facebook", "فيسبوك"],
  [/instagram/i, "instagram", "إنستجرام"],
  [/whatsapp/i, "whatsapp", "واتساب"],
  [/micromessenger/i, "wechat", "وي تشات"],
  [/\bline\//i, "line", "لاين"],
  [/(musical_ly|bytedancewebview|trill_)/i, "tiktok", "تيك توك"],
  [/snapchat/i, "snapchat", "سناب شات"],
  [/twitter/i, "x", "إكس"],
  [/\bgsa\//i, "google", "تطبيق جوجل"],
  [/linkedinapp/i, "linkedin", "لينكدإن"],
  [/pinterest/i, "pinterest", "بينترست"],
  [/discord/i, "discord", "ديسكورد"],
  [/slack/i, "slack", "سلاك"],
];

// An app that opens a link in its own window can hand over the package it came
// from ("android-app://org.telegram.messenger"), which names the app even when
// the user agent does not.
const APP_PACKAGES = {
  "org.telegram.messenger": ["telegram", "تيليجرام"],
  "org.thunderdog.challegram": ["telegram", "تيليجرام"],
  "com.facebook.katana": ["facebook", "فيسبوك"],
  "com.facebook.lite": ["facebook", "فيسبوك"],
  "com.instagram.android": ["instagram", "إنستجرام"],
  "com.whatsapp": ["whatsapp", "واتساب"],
  "com.twitter.android": ["x", "إكس"],
  "com.snapchat.android": ["snapchat", "سناب شات"],
  "com.zhiliaoapp.musically": ["tiktok", "تيك توك"],
  "com.linkedin.android": ["linkedin", "لينكدإن"],
  "com.discord": ["discord", "ديسكورد"],
  "com.slack": ["slack", "سلاك"],
};

function appFromReferrer(referrer) {
  const m = String(referrer || "").match(/^android-app:\/\/([A-Za-z0-9_.]+)/i);
  const hit = m ? APP_PACKAGES[m[1].toLowerCase()] : null;
  return hit ? { key: hit[0], name: hit[1] } : null;
}

function detectInApp(ua, hints) {
  const s = String(ua || "");
  for (let i = 0; i < IN_APP.length; i++) {
    if (IN_APP[i][0].test(s)) return { key: IN_APP[i][1], name: IN_APP[i][2] };
  }
  const fromRef = appFromReferrer(hints && hints.referrer);
  if (fromRef) return fromRef;
  // An Android WebView says so itself: "; wv" and a "Version/4.0" token.
  if (/;\s*wv\b/i.test(s) || /version\/4\.0/i.test(s)) {
    return { key: "webview", name: "متصفح تطبيق" };
  }
  // Android gives a real browser the "Google Chrome" brand. An app's window
  // gets Chromium alone even when its user agent is dressed up as Chrome, which
  // is the case the bare user agent cannot show.
  const brands = String((hints && hints.brands) || "");
  if (
    /android/i.test(s) && brands && !/google chrome/i.test(brands) &&
    !/samsung internet|edge|opera|firefox/i.test(brands)
  ) {
    return { key: "webview", name: "متصفح تطبيق" };
  }
  return { key: "", name: "" };
}

function describeDevice(ua, rawHints) {
  const h = cleanHints(rawHints);
  const inapp = detectInApp(ua, h);
  const uaFam = uaFamily(ua, h.touch);
  const hFam = hintFamily(h.platform);
  // No user agent at all (a call made outside a browser): the client's own
  // platform is the only thing left to go on.
  const family = uaFam === "other" && hFam ? hFam : uaFam;
  // A hint counts only while it agrees with the user agent, or when the user
  // agent says nothing at all.
  const hintsOk = !hFam || hFam === family || uaFam === "other";
  const browser = uaBrowser(ua);
  const model = (hintsOk && h.model) || androidModelFromUA(ua) || "";
  const ver = hintsOk && h.platformVersion ? h.platformVersion : uaVersion(ua, family);

  let label = "جهاز غير معروف";
  let brand = "";
  let platform = "";
  let versionText = "";
  let source = "approx";
  let device = "desktop";

  if (family === "android") {
    const a = androidLabel(model);
    const tablet = /tablet/i.test(h.formFactors);
    brand = a.brand;
    platform = "Android";
    versionText = androidVersion(ver);
    device = tablet ? "tablet" : "android";
    // With no model code the honest name is the system and its version: that
    // is what the browser did say, and the row explains what it withheld.
    label = a.label ||
      (tablet ? "Android tablet" : "Android") + (versionText ? " " + versionText : "");
    source = hintsOk && h.model ? "client" : model ? "ua" : "approx";
  } else if (family === "ios") {
    label = "iPhone";
    platform = "iOS";
    versionText = shortVersion(ver);
    device = "iphone";
    source = "ua";
  } else if (family === "ipados") {
    label = "iPad";
    platform = "iPadOS";
    versionText = shortVersion(ver);
    device = "ipad";
    source = "ua";
  } else if (family === "macos") {
    label = "Mac";
    platform = "macOS";
    versionText = shortVersion(ver);
    device = "desktop";
    source = hintsOk && h.platformVersion ? "client" : "ua";
  } else if (family === "windows") {
    label = "Windows PC";
    platform = "Windows";
    versionText = windowsVersion(ver, ua);
    device = "desktop";
    source = hintsOk && h.platformVersion ? "client" : "ua";
  } else if (family === "chromeos") {
    label = "Chromebook";
    platform = "ChromeOS";
    device = "desktop";
    source = "ua";
  } else if (family === "linux") {
    label = "Linux PC";
    platform = "Linux";
    device = "desktop";
    source = "ua";
  }

  // Apple Silicon is worth saying: Chrome reports architecture "arm" on it and
  // "x86" on an Intel Mac.
  let arch = "";
  if (hintsOk && family === "macos") {
    if (h.architecture === "arm") arch = "Apple Silicon";
    else if (h.architecture === "x86") arch = "Intel";
  }

  return {
    device: device,
    browser: browser.name,
    browserVersion: browser.version,
    os: platform,
    label: label,
    brand: brand,
    model: model,
    platform: platform,
    platformVersion: versionText,
    arch: arch,
    screen: h.screen,
    source: source,
    inapp: inapp.key,
    inappName: inapp.name,
    webview: inapp.key === "webview",
    // Android is the one family whose whole point is the model code, so the row
    // has to know when it is missing rather than quietly be vague.
    modelHidden: family === "android" && !model,
    // Anything not read straight from the client's own hints is approximate:
    // the browser never names an iPhone model, and a bare user agent is a guess.
    approx: source !== "client" || family === "ios" || family === "ipados",
  };
}
// ==== device-label:end ====

async function geo(ip: string): Promise<Record<string, string | null>> {
  const empty = { city: null, region: null, country: null, country_code: null, isp: null };
  if (isPrivateIp(ip)) return empty;
  const withTimeout = async (url: string) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const a = await withTimeout(`https://ipwho.is/${encodeURIComponent(ip)}`);
  if (a && a.success !== false) {
    return {
      city: a.city ?? null,
      region: a.region ?? null,
      country: a.country ?? null,
      country_code: a.country_code ?? null,
      isp: a.connection?.isp ?? a.connection?.org ?? null,
    };
  }
  const b = await withTimeout(
    `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,country,countryCode,isp&lang=en`,
  );
  if (b && b.status === "success") {
    return {
      city: b.city ?? null,
      region: b.regionName ?? null,
      country: b.country ?? null,
      country_code: b.countryCode ?? null,
      isp: b.isp ?? null,
    };
  }
  return empty;
}

function jwtPayload(token: string): Record<string, unknown> {
  try {
    const part = token.split(".")[1] ?? "";
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(pad));
  } catch {
    return {};
  }
}

const maskEmail = (email: string) => {
  const [name, domain] = email.split("@");
  if (!domain) return email;
  return `${name.slice(0, 2)}${"*".repeat(Math.max(2, name.length - 2))}@${domain}`;
};

// One answer for every failed first step: a wrong password, a wrong email and
// an unknown account all read exactly the same, so nothing leaks by difference.
const attempts = (n: number) =>
  n === 1 ? "محاولة واحدة" : n === 2 ? "محاولتين" : n <= 10 ? `${n} محاولات` : `${n} محاولة`;

const badCredentials = (remaining: number) =>
  "الإيميل أو الباسورد غلط." +
  (remaining > 0 ? ` فاضل ${attempts(remaining)} من الشبكة دي قبل القفل المؤقت.` : "") +
  " المحاولات الغلط المتكررة من نفس الشبكة بتقفلها مؤقتاً.";

// A lock names what it is holding, because the two locks behave differently:
// one IP waiting is not the account being shut.
const lockedBody = (seconds: number, level: number, kind: "ip" | "account") => {
  const mins = Math.max(1, Math.ceil(seconds / 60));
  const repeat = level >= 2 ? " (المرة الجاية ساعة، بعد تكرار المحاولات)." : "";
  return {
    ok: false,
    error: kind === "ip" ? "ip_locked" : "locked",
    retry_after: seconds,
    lock_level: level,
    message: kind === "ip"
      ? `الشبكة اللي انت داخل منها مقفولة مؤقتاً بعد محاولات باسورد غلط كتير. ` +
        `جرّب تاني بعد ${mins} دقيقة، أو من شبكة تانية.` + repeat
      : `الحساب مقفول مؤقتاً بعد محاولات كتير من أماكن مختلفة. ` +
        `بعتنا إشعار على تيليجرام فيه لينك بيفك القفل على طول، أو استنى ${mins} دقيقة.` + repeat,
  };
};

const tooManyBody = (retryAfter: number) => {
  const wait = retryAfter >= 60
    ? `${Math.ceil(retryAfter / 60)} دقيقة`
    : `${Math.max(1, retryAfter)} ثانية`;
  return {
    ok: false,
    error: "rate_limited",
    retry_after: retryAfter,
    message: `طلبات كتير من الشبكة دي في وقت قصير. استنى ${wait} وجرب تاني.`,
  };
};

async function lockState(key: string): Promise<{ seconds: number; level: number }> {
  const res = await svc(
    `/rest/v1/admin_lockouts?key=eq.${encodeURIComponent(key)}&select=locked_until,lock_level`,
  );
  if (!res.ok) return { seconds: 0, level: 0 };
  const rows = await res.json().catch(() => []);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { seconds: 0, level: 0 };
  const level = row.lock_level ?? 0;
  if (!row.locked_until) return { seconds: 0, level };
  const seconds = Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 1000);
  return { seconds: Math.max(0, seconds), level };
}

async function failCount(key: string): Promise<number> {
  const res = await svc(`/rest/v1/admin_lockouts?key=eq.${encodeURIComponent(key)}&select=fail_count`);
  if (!res.ok) return 0;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows[0] ? Number(rows[0].fail_count) || 0 : 0;
}

// Counts one failure and answers the lock this key is now under, if any. The
// count only grows inside the window, so typos spread over time never lock.
async function fail(key: string, limit: number): Promise<{ locked: number; level: number }> {
  const { ok, body } = await rpc("admin_fail", {
    p_key: key,
    p_limit: limit,
    p_window_seconds: LIMITS.failWindowMinutes * 60,
  });
  const row = ok && Array.isArray(body) ? body[0] : null;
  if (!row) return { locked: 0, level: 0 };
  const state = await lockState(key);
  return { locked: state.seconds, level: state.level };
}

// One round trip for both windows. Called before anything else looks at the
// request, so a burst never reaches the password check at all.
async function rateLimit(ip: string): Promise<{ allowed: boolean; retry_after: number }> {
  const { ok, body } = await rpc("admin_rate_hit", {
    p_ip: ip,
    p_per_minute: LIMITS.requestsPerMinute,
    p_per_hour: LIMITS.requestsPerHour,
  });
  const row = ok && Array.isArray(body) ? body[0] : null;
  // If the counter itself is unreachable the login still works: the lockout and
  // the password check are the load-bearing parts, not this.
  if (!row) return { allowed: true, retry_after: 0 };
  return { allowed: row.allowed !== false, retry_after: Number(row.retry_after) || 0 };
}

async function clearFail(key: string) {
  await rpc("admin_clear", { p_key: key });
}

async function adminExists(email: string): Promise<boolean> {
  const res = await svc(`/rest/v1/admins?email=eq.${encodeURIComponent(email)}&select=email`);
  if (!res.ok) return false;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

async function pendingFor(email: string) {
  const res = await svc(`/rest/v1/admin_login_pending?email=eq.${encodeURIComponent(email)}&select=*`);
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) ? rows[0] ?? null : null;
}

async function dropPending(email: string) {
  await svc(`/rest/v1/admin_login_pending?email=eq.${encodeURIComponent(email)}`, { method: "DELETE" });
}

// The device row is what lets a session read orders at all, so it is written
// here, from the server's view of the request (the browser cannot know its IP).
async function recordDevice(req: Request, email: string, session: Record<string, any>, hints: unknown) {
  const claims = jwtPayload(String(session.access_token ?? ""));
  const sessionId = (claims.session_id as string) ?? "";
  if (!sessionId) return false;
  const ip = clientIp(req);
  const ua = req.headers.get("user-agent") ?? "";
  // If the page could not read the model but the browser sent it as a client
  // hint header, that header is the same fact from the same device.
  const headerModel = (req.headers.get("sec-ch-ua-model") ?? "").slice(0, 64);
  const incoming = hints && typeof hints === "object" ? { ...(hints as Record<string, unknown>) } : null;
  if (incoming && !incoming.model && headerModel) incoming.model = headerModel;
  const agent = describeDevice(ua, incoming);
  // What actually arrived, so a row that could not be named can be explained
  // later instead of guessed at.
  const snap = cleanHints(incoming);
  const snapshot = {
    sent: !!incoming,
    model: snap.model,
    platform: snap.platform,
    platformVersion: snap.platformVersion,
    brands: snap.brands,
    formFactors: snap.formFactors,
    arch: snap.architecture,
    screen: snap.screen,
    tz: snap.tz,
    lang: snap.lang,
    referrer: snap.referrer,
    touch: snap.touch,
    header_model: headerModel,
  };
  const where = await geo(ip);

  const res = await svc(`/rest/v1/admin_devices?on_conflict=session_id`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      email,
      user_id: session.user?.id ?? claims.sub ?? null,
      session_id: sessionId,
      ip: ip || null,
      device: agent.device,
      browser: agent.browser,
      os: agent.os,
      user_agent: ua.slice(0, 400),
      label: agent.label,
      label_source: agent.source,
      label_approx: agent.approx,
      brand: agent.brand || null,
      model: agent.model || null,
      platform: agent.platform || null,
      platform_version: agent.platformVersion || null,
      browser_version: agent.browserVersion || null,
      arch: agent.arch || null,
      screen: agent.screen || null,
      inapp: agent.inapp || null,
      inapp_name: agent.inappName || null,
      webview: agent.webview,
      model_hidden: agent.modelHidden,
      hints: snapshot,
      city: where.city,
      region: where.region,
      country: where.country,
      country_code: where.country_code,
      isp: where.isp,
    }),
  });
  return res.ok;
}

// ---------- the way back in ----------
// A lock must never be the only door. When the account ceiling is reached the
// owner is told on Telegram, and the message carries a link that lifts the lock
// without going through it.
//
// The link carries a random 192-bit token; only its SHA-256 is stored, it
// expires in LIMITS.unlockHours and it works once. Nothing in the link can be
// guessed, and nothing in it has to stay secret on the server side.

const enc = new TextEncoder();

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function issueUnlockLink(email: string): Promise<string> {
  const raw = new Uint8Array(24);
  crypto.getRandomValues(raw);
  const token = b64url(raw);
  const expires = new Date(Date.now() + LIMITS.unlockHours * 3600 * 1000).toISOString();
  const res = await svc(`/rest/v1/admin_unlock_links`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ token_hash: await sha256Hex(token), email, expires_at: expires }),
  });
  if (!res.ok) throw new Error(`unlock link not stored: ${res.status}`);
  return `${ADMIN_PAGE}?unlock=${encodeURIComponent(token)}`;
}

// Returns the email the link belongs to, and spends the link.
async function spendUnlockLink(token: string): Promise<string | null> {
  const clean = String(token || "").trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(clean)) return null;
  const hash = await sha256Hex(clean);
  const res = await svc(
    `/rest/v1/admin_unlock_links?token_hash=eq.${hash}&used_at=is.null&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=email`,
  );
  const rows = res.ok ? await res.json().catch(() => []) : [];
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row?.email) return null;
  const spent = await svc(`/rest/v1/admin_unlock_links?token_hash=eq.${hash}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ used_at: new Date().toISOString() }),
  });
  if (!spent.ok) return null;
  return String(row.email).toLowerCase();
}

// The owner hears about the ceiling on Telegram, through the same bot the shop
// already uses for orders. admin_alerts keeps whether it actually went out, so
// "was he told?" is a row and not a guess.
async function alertAccountCeiling(req: Request, email: string) {
  const ip = clientIp(req);
  const once = await rpc("admin_throttle_hit", {
    p_key: `alert:${email}`,
    p_limit: 1,
    p_window_seconds: LIMITS.alertRepeatMinutes * 60,
  });
  const row = once.ok && Array.isArray(once.body) ? once.body[0] : null;
  if (row && row.allowed === false) return; // already told him this hour

  const link = await issueUnlockLink(email).catch(() => "");
  const text = [
    "🔒 <b>قفل أمان على أدمن OVERPRINT</b>",
    "",
    `وصلنا ${LIMITS.wrongPasswordsPerAccount} باسورد غلط لإيميل الأدمن في آخر ساعة، من عناوين IP مختلفة. الحساب اتقفل مؤقتاً 15 دقيقة.`,
    `آخر IP حاول: <code>${ip}</code>`,
    "",
    "لو ده مش انت: محدش دخل، ومفيش حاجة اتغيرت، والحساب هيتفك لوحده بعد 15 دقيقة.",
    link
      ? `لو مستعجل، افتح اللينك ده وهيفك القفل على طول (صالح ${LIMITS.unlockHours} ساعة وبيشتغل مرة واحدة):\n${link}`
      : "لو مستعجل، استنى القفل يخلص لوحده.",
  ].join("\n");

  let delivered = false;
  let detail = "";
  const tg = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
  const chat = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";
  if (!tg || !chat) {
    detail = "no telegram secret";
  } else {
    try {
      const res = await fetch(`https://api.telegram.org/bot${tg}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chat,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      });
      const body = await res.json().catch(() => null);
      delivered = res.ok && body?.ok === true;
      detail = delivered
        ? "sent"
        : `telegram ${res.status} ${String(body?.description ?? "").slice(0, 120)}`;
    } catch (err) {
      detail = `telegram error ${String((err as Error)?.message ?? err).slice(0, 120)}`;
    }
  }
  await svc(`/rest/v1/admin_alerts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ email, ip, kind: "account_ceiling", delivered, detail }),
  });
}

// ---------- actions ----------

async function start(req: Request, email: string, password: string) {
  if (!EMAIL_RE.test(email) || !password) {
    return json({ ok: false, error: "input", message: "اكتب الإيميل والباسورد." }, 400, req);
  }

  const ipKey = `ip:${clientIp(req)}`;
  const accountKey = `email:${email}`;
  // Both locks are checked before the password is looked at, and each says
  // which one it is: the account being shut is not the same as one network
  // having to wait.
  const accountLock = await lockState(accountKey);
  if (accountLock.seconds > 0) {
    return json(lockedBody(accountLock.seconds, accountLock.level, "account"), 423, req);
  }
  const ipLock = await lockState(ipKey);
  if (ipLock.seconds > 0) return json(lockedBody(ipLock.seconds, ipLock.level, "ip"), 423, req);

  if (!(await adminExists(email))) {
    // An account that is not an admin costs the same time and says the same
    // thing as a wrong password, and it only spends the caller's own budget.
    await new Promise((r) => setTimeout(r, 350));
    const f = await fail(ipKey, LIMITS.wrongPasswordsPerIp);
    if (f.locked > 0) return json(lockedBody(f.locked, f.level, "ip"), 423, req);
    const left = Math.max(0, LIMITS.wrongPasswordsPerIp - (await failCount(ipKey)));
    return json({ ok: false, error: "bad_credentials", remaining: left, message: badCredentials(left) }, 401, req);
  }

  const tokenRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (!tokenRes.ok) {
    // A wrong password costs the caller's network and, far more slowly, the
    // account. The account is checked first so the ceiling's message and alert
    // are what he sees on the attempt that trips it.
    const ipFail = await fail(ipKey, LIMITS.wrongPasswordsPerIp);
    const acctFail = await fail(accountKey, LIMITS.wrongPasswordsPerAccount);
    if (acctFail.locked > 0) {
      await alertAccountCeiling(req, email);
      return json(lockedBody(acctFail.locked, acctFail.level, "account"), 423, req);
    }
    if (ipFail.locked > 0) return json(lockedBody(ipFail.locked, ipFail.level, "ip"), 423, req);
    const left = Math.max(0, LIMITS.wrongPasswordsPerIp - (await failCount(ipKey)));
    return json({ ok: false, error: "bad_credentials", remaining: left, message: badCredentials(left) }, 401, req);
  }

  // The password was right. That session is not the login: throw it away so a
  // password alone can never open the panel.
  const session = await tokenRes.json().catch(() => null);
  if (session?.access_token) {
    await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, {
      method: "POST",
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${session.access_token}` },
    }).catch(() => {});
  }

  await clearFail(`email:${email}`);
  await clearFail(ipKey);

  const prev = await pendingFor(email);
  const recent = prev && prev.last_sent_at &&
    Date.now() - new Date(prev.last_sent_at).getTime() < 15 * 60 * 1000;
  const sends = recent ? Number(prev?.otp_sent_count ?? 0) : 0;
  if (sends >= OTP_SENDS) {
    return json(
      { ok: false, error: "otp_rate", message: "بعتنالك كود كتير في وقت قصير. استنى ربع ساعة وجرب تاني." },
      429,
      req,
    );
  }

  const otpRes = await fetch(`${SUPABASE_URL}/auth/v1/otp`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, create_user: false }),
  });
  if (!otpRes.ok) {
    const body = await otpRes.text().catch(() => "");
    const tooMany = otpRes.status === 429 || /rate|limit|exceeded/i.test(body);
    return json(
      {
        ok: false,
        error: tooMany ? "otp_rate" : "otp_failed",
        message: tooMany
          ? "بعتنالك كود كتير في وقت قصير. استنى شوية وجرب تاني."
          : "مش قادرين نبعت الكود دلوقتي. جرب تاني بعد شوية.",
      },
      tooMany ? 429 : 502,
      req,
    );
  }

  await svc(`/rest/v1/admin_login_pending?on_conflict=email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({
      email,
      started_at: new Date().toISOString(),
      otp_attempts: 0,
      otp_sent_count: sends + 1,
      last_sent_at: new Date().toISOString(),
    }),
  });

  return json({ ok: true, step: "code", masked: maskEmail(email) }, 200, req);
}

async function verify(req: Request, email: string, code: string, hints: unknown) {
  const ipKey = `ip:${clientIp(req)}`;
  const emailLock = await lockState(`email:${email}`);
  if (emailLock.seconds > 0) {
    return json(lockedBody(emailLock.seconds, emailLock.level, "account"), 423, req);
  }
  const ipLock = await lockState(ipKey);
  if (ipLock.seconds > 0) return json(lockedBody(ipLock.seconds, ipLock.level, "ip"), 423, req);

  const clean = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6,10}$/.test(clean)) {
    return json({ ok: false, error: "input", message: "اكتب الكود اللي وصلك على الإيميل." }, 400, req);
  }

  const row = await pendingFor(email);
  if (!row) {
    return json(
      { ok: false, error: "no_pending", message: "ابدأ من الأول: اكتب الإيميل والباسورد تاني." },
      409,
      req,
    );
  }
  if (Date.now() - new Date(row.started_at).getTime() > PENDING_MINUTES * 60 * 1000) {
    await dropPending(email);
    return json({ ok: false, error: "expired", message: "الكود خلص وقته. ابدأ من الأول." }, 409, req);
  }

  const res = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "email", email, token: clean }),
  });

  if (!res.ok) {
    const attempts = Number(row.otp_attempts ?? 0) + 1;
    if (attempts >= OTP_TRIES) {
      await dropPending(email);
      const f = await fail(ipKey, LIMITS.wrongPasswordsPerIp);
      if (f.locked > 0) return json(lockedBody(f.locked, f.level, "ip"), 423, req);
      return json(
        { ok: false, error: "code_dead", message: "الكود غلط كتير. ابدأ من الأول: الإيميل والباسورد." },
        401,
        req,
      );
    }
    await svc(`/rest/v1/admin_login_pending?email=eq.${encodeURIComponent(email)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ otp_attempts: attempts }),
    });
    return json(
      {
        ok: false,
        error: "bad_code",
        remaining: OTP_TRIES - attempts,
        message: `الكود غلط. فاضل ${OTP_TRIES - attempts} محاولات.`,
      },
      401,
      req,
    );
  }

  const session = await res.json().catch(() => null);
  if (!session?.access_token) {
    return json({ ok: false, error: "no_session", message: "حصلت مشكلة. جرب تاني." }, 502, req);
  }

  await clearFail(`email:${email}`);
  await clearFail(ipKey);
  await dropPending(email);
  const recorded = await recordDevice(req, email, session, hints);

  return json(
    {
      ok: true,
      step: "in",
      email,
      recorded,
      session: {
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: session.expires_in ?? 3600,
      },
    },
    200,
    req,
  );
}

// The mail carried a sign-in link instead of a code: the page arrives holding a
// session. Open access only if the password step happened minutes ago.
async function attach(req: Request, hints: unknown) {
  const header = req.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return json({ ok: false, error: "auth" }, 401, req);

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${match[1]}`, apikey: ANON_KEY },
  });
  if (!userRes.ok) return json({ ok: false, error: "auth", message: "اللينك ده مش صالح." }, 401, req);
  const user = await userRes.json().catch(() => null);
  const email = String(user?.email ?? "").toLowerCase();
  if (!(await adminExists(email))) return json({ ok: false, error: "forbidden" }, 403, req);

  const row = await pendingFor(email);
  if (!row || Date.now() - new Date(row.started_at).getTime() > PENDING_MINUTES * 60 * 1000) {
    return json(
      {
        ok: false,
        error: "no_pending",
        message: "اللينك مش من تسجيل دخول بدأ من الصفحة دي. سجّل دخول بالإيميل والباسورد.",
      },
      409,
      req,
    );
  }

  const recorded = await recordDevice(req, email, { access_token: match[1], user }, hints);
  await dropPending(email);
  await clearFail(`email:${email}`);
  await clearFail(`ip:${clientIp(req)}`);
  return json({ ok: true, step: "in", email, recorded }, 200, req);
}

async function revoke(req: Request, sessionId: string) {
  const header = req.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return json({ ok: false, error: "auth" }, 401, req);

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${match[1]}`, apikey: ANON_KEY },
  });
  if (!userRes.ok) return json({ ok: false, error: "auth" }, 401, req);
  const user = await userRes.json().catch(() => null);
  const email = String(user?.email ?? "").toLowerCase();
  const claims = jwtPayload(match[1]);
  if (claims.aal !== "aal2" || !(await adminExists(email))) {
    return json(
      { ok: false, error: "aal", message: "لازم كود تطبيق المصادقة الأول قبل ما تقفل جهاز." },
      403,
      req,
    );
  }
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(sessionId || ""))) {
    return json({ ok: false, error: "input" }, 400, req);
  }
  if (sessionId === claims.session_id) {
    return json(
      { ok: false, error: "self", message: "الجهاز ده هو اللي انت شغال عليه دلوقتي. سجّل خروج منه بدل ما تقفله." },
      400,
      req,
    );
  }

  const res = await svc(`/rest/v1/admin_devices?session_id=eq.${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ revoked_at: new Date().toISOString(), revoked_by: email }),
  });
  const rows = res.ok ? await res.json().catch(() => []) : [];
  if (!Array.isArray(rows) || !rows.length) {
    return json({ ok: false, error: "not_found", message: "الجهاز ده مش موجود." }, 404, req);
  }
  return json({ ok: true, revoked: sessionId }, 200, req);
}

// A signed-out device keeps its row so the list can show that it was closed.
// Deleting removes it for good. Only a row that is already closed may go, so
// this can never cut off a session that is still open, and the account's own
// current device is refused. With the row gone there is no live device left, so
// the orders policy (session_live) answers nothing to that session.
async function deleteDevice(req: Request, sessionId: string) {
  const header = req.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return json({ ok: false, error: "auth" }, 401, req);

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${match[1]}`, apikey: ANON_KEY },
  });
  if (!userRes.ok) return json({ ok: false, error: "auth" }, 401, req);
  const user = await userRes.json().catch(() => null);
  const email = String(user?.email ?? "").toLowerCase();
  const claims = jwtPayload(match[1]);
  if (claims.aal !== "aal2" || !(await adminExists(email))) {
    return json(
      { ok: false, error: "aal", message: "لازم كود تطبيق المصادقة الأول قبل ما تمسح جهاز." },
      403,
      req,
    );
  }
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(sessionId || ""))) {
    return json({ ok: false, error: "input" }, 400, req);
  }
  if (sessionId === claims.session_id) {
    return json(
      { ok: false, error: "self", message: "الجهاز ده هو اللي انت شغال عليه دلوقتي." },
      400,
      req,
    );
  }

  const look = await svc(
    `/rest/v1/admin_devices?session_id=eq.${encodeURIComponent(sessionId)}&select=id,revoked_at`,
  );
  const found = look.ok ? await look.json().catch(() => []) : [];
  const row = Array.isArray(found) ? found[0] : null;
  if (!row) return json({ ok: false, error: "not_found", message: "الجهاز ده مش موجود." }, 404, req);
  if (!row.revoked_at) {
    return json(
      { ok: false, error: "not_revoked", message: "اقفل الجهاز الأول، وبعدين امسحه من القايمة." },
      400,
      req,
    );
  }

  const del = await svc(`/rest/v1/admin_devices?session_id=eq.${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    headers: { Prefer: "return=representation" },
  });
  const gone = del.ok ? await del.json().catch(() => []) : [];
  if (!Array.isArray(gone) || !gone.length) {
    return json({ ok: false, error: "not_found", message: "الجهاز ده مش موجود." }, 404, req);
  }
  return json({ ok: true, deleted: sessionId }, 200, req);
}

// Lifting a lock cannot depend on the lock. Holding the signed link the owner
// was sent is the proof; it clears the account lock and the lock on the network
// the link was opened from, which is the network he is sitting behind.
async function unlock(req: Request, token: string) {
  const email = await spendUnlockLink(token);
  if (!email) {
    return json(
      {
        ok: false,
        error: "bad_token",
        message: "اللينك مش صالح أو خلص وقته. جرّب تدخل عادي، أو استنى القفل يخلص لوحده.",
      },
      401,
      req,
    );
  }
  await clearFail(`email:${email}`);
  await clearFail(`ip:${clientIp(req)}`);
  return json(
    { ok: true, unlocked: true, message: "تم فك القفل. اكتب الإيميل والباسورد دلوقتي." },
    200,
    req,
  );
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true }, 200, req);
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, req);
  if (!SUPABASE_URL || !SERVICE_KEY || !ANON_KEY) {
    return json({ ok: false, error: "not configured" }, 500, req);
  }

  // Counted before anything else, so a flood is answered by the counter and
  // never reaches the password check or the auth server behind it.
  const rate = await rateLimit(clientIp(req));
  if (!rate.allowed) {
    return json(tooManyBody(rate.retry_after), 429, req, {
      "retry-after": String(rate.retry_after),
    });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "bad json" }, 400, req);
  }

  const action = String(body?.action ?? "start");
  const email = String(body?.email ?? "").trim().toLowerCase();
  const password = String(body?.password ?? "");
  const code = String(body?.code ?? "");
  // The page sends what the browser gave up about the machine; nothing else is
  // trusted to describe the device.
  const hints = body?.device ?? null;

  try {
    if (action === "start") return await start(req, email, password);
    if (action === "verify") return await verify(req, email, code, hints);
    if (action === "attach") return await attach(req, hints);
    if (action === "revoke") return await revoke(req, String(body?.session_id ?? ""));
    if (action === "delete_device") return await deleteDevice(req, String(body?.session_id ?? ""));
    if (action === "unlock") return await unlock(req, String(body?.token ?? ""));
    return json({ ok: false, error: "action" }, 400, req);
  } catch (err) {
    console.error("admin-login", action, err);
    return json({ ok: false, error: "server", message: "حصلت مشكلة في السيرفر. جرب تاني." }, 500, req);
  }
});
