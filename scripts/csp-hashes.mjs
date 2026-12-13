#!/usr/bin/env node
// The admin page's CSP allows its own inline style and script by exact SHA-256
// hash, in two places that must agree: the meta tag inside admin.html (used on
// GitHub Pages, which cannot set headers) and the header in vercel.json (used
// on the Vercel mirror). Editing either block in admin.html without this script
// leaves a page whose own code the browser refuses to run.
//
//   node scripts/csp-hashes.mjs          # rewrite both places
//   node scripts/csp-hashes.mjs --check  # fail if they are out of date
//
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = join(root, "admin.html");
const vercel = join(root, "vercel.json");
const check = process.argv.includes("--check");

const hashOf = (text) => "'sha256-" + createHash("sha256").update(text, "utf8").digest("base64") + "'";

function block(html, open, close) {
  const from = html.indexOf(open);
  if (from < 0) throw new Error(`no ${open} in admin.html`);
  const start = from + open.length;
  const to = html.indexOf(close, start);
  if (to < 0) throw new Error(`no ${close} after ${open} in admin.html`);
  return html.slice(start, to);
}

const html = readFileSync(page, "utf8");
const styleHash = hashOf(block(html, "<style>", "</style>"));
const scriptHash = hashOf(block(html, '<script type="module">', "</script>"));

const rewrite = (source, where) => {
  let out = source;
  const swap = (re, replacement) => {
    if (!re.test(out)) throw new Error(`${where}: no ${re} to replace`);
    out = out.replace(re, replacement);
  };
  swap(/script-src 'self' 'sha256-[^']+'/, `script-src 'self' ${scriptHash}`);
  swap(/style-src 'self' 'sha256-[^']+'/, `style-src 'self' ${styleHash}`);
  return out;
};

const nextHtml = rewrite(html, "admin.html");
const nextVercel = rewrite(readFileSync(vercel, "utf8"), "vercel.json");

if (check) {
  const stale = [];
  if (nextHtml !== html) stale.push("admin.html meta tag");
  if (nextVercel !== readFileSync(vercel, "utf8")) stale.push("vercel.json header");
  if (stale.length) {
    console.error("CSP hashes are out of date in: " + stale.join(", "));
    process.exit(1);
  }
  console.log("CSP hashes match the page: " + scriptHash + " / " + styleHash);
} else {
  if (nextHtml !== html) writeFileSync(page, nextHtml);
  if (nextVercel !== readFileSync(vercel, "utf8")) writeFileSync(vercel, nextVercel);
  console.log("script " + scriptHash);
  console.log("style  " + styleHash);
}
