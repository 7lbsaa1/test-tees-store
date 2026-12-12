#!/usr/bin/env node
// Unit checks for the device name shown in the admin devices list.
//
// The logic lives inside the admin-login edge function, which deploys as a
// single file, so this slices the marked block out of index.ts and runs that
// here. One copy of the rules, tested where they are deployed from.
//
//   node scripts/device-label-test.mjs
//
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "supabase/functions/admin-login/index.ts"), "utf8");
const from = source.indexOf("// ==== device-label:start ====");
const to = source.indexOf("// ==== device-label:end ====");
if (from < 0 || to < 0) {
  console.error("device-label block markers not found in admin-login/index.ts");
  process.exit(1);
}
const block = source.slice(from, to);
const { describeDevice } = new Function(block + "\nreturn { describeDevice };" )();

const UA = {
  samsung: "Mozilla/5.0 (Linux; Android 10; SM-A105F Build/QP1A.190711.020; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36",
  samsungInternet: "Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36",
  pixel: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36",
  xiaomi: "Mozilla/5.0 (Linux; Android 11; Redmi Note 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1",
  ipadDesktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  winChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  // The reduced Chrome on Android user agent: no model, no version, only "K".
  chromeReduced: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36",
  telegramAndroid: "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36",
  telegramNamed: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Telegram/10.2.1",
  facebookAndroid: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 [FBAN/FB4A;FBAV/460.0.0.0;FBBV/587123456;]",
  instagramIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 320.0.0.35.101",
  whatsappAndroid: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 WhatsApp/2.24.25.8",
};

const cases = [
  {
    name: "Samsung A10, Chrome on Android sending high-entropy hints",
    ua: UA.samsung,
    hints: { platform: "Android", platformVersion: "13.0.0", model: "SM-A105F", mobile: true, touch: 5, screen: "412x915", tz: "Africa/Cairo" },
    expect: { label: "SAMSUNG Galaxy A10", brand: "SAMSUNG", model: "SM-A105F", platform: "Android", platformVersion: "13", browser: "Chrome", browserVersion: "131", source: "client", approx: false },
  },
  {
    name: "Samsung code with no name in the map",
    ua: UA.samsung,
    hints: { platform: "Android", platformVersion: "12", model: "SM-A065F", touch: 5 },
    expect: { label: "SAMSUNG SM-A065F", model: "SM-A065F", source: "client", approx: false },
  },
  {
    name: "Samsung with no hints at all (user agent only)",
    ua: UA.samsung,
    hints: null,
    expect: { label: "SAMSUNG Galaxy A10", model: "SM-A105F", source: "ua", approx: true, platformVersion: "10" },
  },
  {
    name: "Samsung Internet on a Galaxy A53",
    ua: UA.samsungInternet,
    hints: { platform: "Android", platformVersion: "13", model: "SM-A536B", touch: 5 },
    expect: { label: "SAMSUNG Galaxy A53", browser: "Samsung Internet", browserVersion: "23", source: "client", approx: false },
  },
  {
    name: "His phone: realme 12 Pro, model code mapped to its name",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "16.0.0", model: "RMX3842", brands: "Chromium 154, Google Chrome 154", touch: 5, screen: "360x804" },
    expect: { label: "realme 12 Pro 5G", brand: "realme", model: "RMX3842", source: "client", approx: false, modelHidden: false },
  },
  {
    name: "A realme code with no confirmed name keeps its code",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "14.0.0", model: "RMX3999", brands: "Chromium 154, Google Chrome 154" },
    expect: { label: "realme RMX3999", brand: "realme", model: "RMX3999" },
  },
  {
    name: "Pixel 7 with hints",
    ua: UA.pixel,
    hints: { platform: "Android", platformVersion: "14.0.0", model: "Pixel 7", touch: 5 },
    expect: { label: "Google Pixel 7", brand: "Google", source: "client", approx: false },
  },
  {
    name: "Xiaomi marketing name from the user agent",
    ua: UA.xiaomi,
    hints: null,
    expect: { label: "Xiaomi Redmi Note 8 Pro", brand: "Xiaomi", source: "ua", approx: true },
  },
  {
    name: "iPhone (browsers never name the model)",
    ua: UA.iphone,
    hints: null,
    expect: { label: "iPhone", platform: "iOS", platformVersion: "17.2", device: "iphone", browser: "Safari", browserVersion: "17", approx: true },
  },
  {
    name: "iPad asking for the desktop site (Mac user agent, touch points)",
    ua: UA.ipadDesktop,
    hints: { touch: 5, screen: "1024x1366" },
    expect: { label: "iPad", platform: "iPadOS", platformVersion: "17.2", device: "ipad", approx: true },
  },
  {
    name: "MacBook, Chrome on Apple Silicon",
    ua: UA.macChrome,
    hints: { platform: "macOS", platformVersion: "14.2.1", architecture: "arm", bitness: "64", touch: 0, screen: "1512x982" },
    expect: { label: "Mac", platform: "macOS", platformVersion: "14.2", arch: "Apple Silicon", source: "client", approx: false, screen: "1512x982" },
  },
  {
    name: "MacBook, Chrome on an Intel Mac",
    ua: UA.macChrome,
    hints: { platform: "macOS", platformVersion: "13.6.1", architecture: "x86", bitness: "64" },
    expect: { label: "Mac", arch: "Intel", platformVersion: "13.6" },
  },
  {
    name: "Windows 11 from the hint version",
    ua: UA.winChrome,
    hints: { platform: "Windows", platformVersion: "15.0.0", architecture: "x86" },
    expect: { label: "Windows PC", platform: "Windows", platformVersion: "11", source: "client", approx: false },
  },
  {
    name: "Windows with no hints is only a Windows version number",
    ua: UA.winChrome,
    hints: null,
    expect: { label: "Windows PC", platformVersion: "10", source: "ua", approx: true },
  },
  {
    name: "Hints that contradict the user agent are dropped",
    ua: UA.iphone,
    hints: { platform: "Android", platformVersion: "13", model: "SM-A105F" },
    expect: { label: "iPhone", platform: "iOS", model: "", source: "ua", approx: true },
  },
  {
    name: "Hostile hint strings never reach the label",
    ua: UA.samsung,
    hints: { platform: "Android", model: "<img src=x onerror=alert(1)>", touch: 5 },
    expect: { label: "SAMSUNG Galaxy A10", model: "SM-A105F" },
  },
  {
    name: "His phone: reduced Android user agent, hints give the system but no model",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "16.0.0", model: "", brands: "Chromium 146, Google Chrome 146", touch: 5, screen: "360x804" },
    expect: { label: "Android 16", model: "", modelHidden: true, inapp: "", source: "approx", approx: true, platformVersion: "16" },
  },
  {
    name: "Chrome on Android that does answer the model",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "16.0.0", model: "SM-A105F", brands: "Chromium 146, Google Chrome 146", touch: 5 },
    expect: { label: "SAMSUNG Galaxy A10", model: "SM-A105F", modelHidden: false, inapp: "", source: "client", approx: false },
  },
  {
    // Telegram on Android shows a plain WebView window and names no app, so the
    // row can only say "an app's browser". A UA that names the app is below.
    name: "An app window that names no app (plain Android WebView)",
    ua: UA.telegramAndroid,
    hints: { platform: "Android", platformVersion: "14.0.0", model: "", brands: "Chromium 131", touch: 5 },
    expect: { label: "Android 14", inapp: "webview", inappName: "متصفح تطبيق", webview: true, modelHidden: true },
  },
  {
    name: "App window that names itself in the user agent",
    ua: UA.telegramNamed,
    hints: { platform: "Android", platformVersion: "13.0.0", model: "", touch: 5 },
    expect: { label: "Android 13", inapp: "telegram", webview: false, modelHidden: true },
  },
  {
    name: "An app window that hands over its package name",
    ua: UA.telegramAndroid,
    hints: { platform: "Android", platformVersion: "14.0.0", model: "", referrer: "android-app://org.telegram.messenger" },
    expect: { label: "Android 14", inapp: "telegram", inappName: "تيليجرام", modelHidden: true },
  },
  {
    name: "A web link from Telegram in a real browser is not Telegram's window",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "16.0.0", model: "", brands: "Chromium 146, Google Chrome 146", referrer: "https://t.me/somechannel" },
    expect: { label: "Android 16", inapp: "", modelHidden: true },
  },
  {
    name: "Facebook's package name",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "15.0.0", model: "", referrer: "android-app://com.facebook.katana" },
    expect: { inapp: "facebook", inappName: "فيسبوك" },
  },
  {
    name: "Chrome-dressed app window: Chromium brand alone gives it away",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "15.0.0", model: "", brands: "Chromium 146", touch: 5 },
    expect: { label: "Android 15", inapp: "webview", inappName: "متصفح تطبيق", modelHidden: true },
  },
  {
    name: "Facebook in-app browser",
    ua: UA.facebookAndroid,
    hints: { platform: "Android", platformVersion: "14.0.0", model: "", brands: "Chromium 131, Google Chrome 131" },
    expect: { label: "Android 14", inapp: "facebook", inappName: "فيسبوك", modelHidden: true },
  },
  {
    name: "Instagram in-app browser on an iPhone",
    ua: UA.instagramIphone,
    hints: { touch: 5 },
    expect: { label: "iPhone", inapp: "instagram", inappName: "إنستجرام", modelHidden: false },
  },
  {
    name: "WhatsApp in-app browser",
    ua: UA.whatsappAndroid,
    hints: { platform: "Android", platformVersion: "13.0.0", model: "" },
    expect: { label: "Android 13", inapp: "whatsapp", modelHidden: true },
  },
  {
    name: "Android tablet form factor",
    ua: UA.chromeReduced,
    hints: { platform: "Android", platformVersion: "14.0.0", model: "", formFactors: ["Tablet"], brands: "Chromium 146, Google Chrome 146" },
    expect: { label: "Android tablet 14", device: "tablet", modelHidden: true },
  },
  {
    name: "Samsung Internet still gives the model in the user agent",
    ua: UA.samsungInternet,
    hints: { platform: "Android", platformVersion: "13.0.0", model: "", brands: "Chromium 115, Google Chrome 115, Samsung Internet 23" },
    expect: { label: "SAMSUNG Galaxy A53", model: "SM-A536B", inapp: "", modelHidden: false, source: "ua" },
  },
  {
    name: "Nothing usable at all",
    ua: "",
    hints: null,
    expect: { label: "جهاز غير معروف", source: "approx", approx: true, device: "desktop" },
  },
  {
    name: "No user agent, platform hint only",
    ua: "",
    hints: { platform: "Android", platformVersion: "13", model: "SM-A105F" },
    expect: { label: "SAMSUNG Galaxy A10", source: "client", approx: false },
  },
];

let failed = 0;
const rows = [];
for (const c of cases) {
  const got = describeDevice(c.ua, c.hints);
  const bad = Object.entries(c.expect).filter(([k, v]) => got[k] !== v);
  if (bad.length) failed++;
  rows.push({
    case: c.name,
    label: got.label,
    details: [got.browser, got.browserVersion, got.platform, got.platformVersion, got.model, got.arch, got.screen].filter(Boolean).join(" · "),
    source: got.source,
    approx: got.approx,
    result: bad.length ? "FAIL " + bad.map(([k, v]) => `${k}: want ${JSON.stringify(v)} got ${JSON.stringify(got[k])}`).join("; ") : "ok",
  });
}

for (const r of rows) {
  console.log(`${r.result === "ok" ? "ok  " : "FAIL"} ${r.case}`);
  console.log(`     label: ${r.label}   [${r.details}]   source=${r.source} approx=${r.approx}`);
  if (r.result !== "ok") console.log(`     ${r.result}`);
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
