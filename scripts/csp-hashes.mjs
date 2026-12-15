#!/usr/bin/env node
// Each signed-in page allows its own inline module by exact SHA-256 hash, in two
// places that must agree: the meta tag inside the page (used on GitHub Pages,
// which cannot set headers) and the header in vercel.json (used on the Vercel
// mirror). Editing a page's script without running this leaves a page whose own
// code the browser refuses to run.
//
//   node scripts/csp-hashes.mjs          # rewrite every place
//   node scripts/csp-hashes.mjs --check  # fail if any of them is out of date
//
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vercelPath = join(root, "vercel.json");
const pages = ["admin.html", "panel.html"];
const check = process.argv.includes("--check");

const hashOf = (text) => "'sha256-" + createHash("sha256").update(text, "utf8").digest("base64") + "'";
const HASH = /script-src 'self' 'sha256-[^']+'/;

function scriptOf(html, page) {
  const open = '<script type="module">';
  const from = html.indexOf(open);
  if (from < 0) throw new Error(`no ${open} in ${page}`);
  const start = from + open.length;
  const to = html.indexOf("</script>", start);
  if (to < 0) throw new Error(`no </script> after ${open} in ${page}`);
  return html.slice(start, to);
}

function swap(text, hash, where) {
  if (!HASH.test(text)) throw new Error(`${where}: no script-src hash to replace`);
  return text.replace(HASH, `script-src 'self' ${hash}`);
}

// Only the CSP of the entry named by `source` is touched: the first hash after
// that entry's own "source" line belongs to it.
function swapInVercel(text, source, hash) {
  const marker = `"source": "${source}"`;
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`vercel.json: no header entry for ${source}`);
  const head = text.slice(0, at);
  const rest = text.slice(at);
  if (!HASH.test(rest)) throw new Error(`vercel.json: no CSP hash in the ${source} entry`);
  return head + rest.replace(HASH, `script-src 'self' ${hash}`);
}

const stale = [];
const hashes = {};

for (const page of pages) {
  const path = join(root, page);
  const html = readFileSync(path, "utf8");
  const hash = hashOf(scriptOf(html, page));
  hashes[page] = hash;
  const next = swap(html, hash, page);
  if (next !== html) {
    stale.push(`${page} meta tag`);
    if (!check) writeFileSync(path, next);
  }
}

let vercel = readFileSync(vercelPath, "utf8");
let nextVercel = vercel;
for (const page of pages) nextVercel = swapInVercel(nextVercel, "/" + page, hashes[page]);
if (nextVercel !== vercel) {
  stale.push("vercel.json headers");
  if (!check) writeFileSync(vercelPath, nextVercel);
}

if (check) {
  if (stale.length) {
    console.error("CSP hashes are out of date in: " + stale.join(", "));
    process.exit(1);
  }
  console.log(
    "CSP hashes match the pages: " + pages.map((p) => `${p} ${hashes[p]}`).join(" / ")
  );
} else {
  for (const page of pages) console.log(`${page}: script ${hashes[page]}`);
}
