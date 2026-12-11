/* OVERPRINT — مراجعة الطلب.
   The buyer types the code they got at checkout and sees the order status and
   its times. The track_order function behind it returns only the status and
   those times for one code: no name, phone, address or items can come back. */
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const SUPABASE_URL = "https://fnhlnxhmqufjwpqdeknv.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZuaGxueGhtcXVmandwcWRla252Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5ODAxNDIsImV4cCI6MjExMjU1NjE0Mn0.GA7FvP1GX97sJ3dDrizu63Qt5VbQHE_mn7BFBpjhgmw";

// The public key can call one thing: track_order. It answers with the status
// and its times for a single code, never a name, phone, address or items.
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

(() => {

  const LABELS = {
    new: { text: "تم استلام الطلب", hint: "طلبك وصلنا وبنجهّزه.", cls: "new" },
    prepared: { text: "تم التجهيز", hint: "طلبك اتجهّز ومستني الشحن.", cls: "prep" },
    shipping: { text: "في الطريق", hint: "طلبك في الطريق ليك.", cls: "ship" },
    delivered: { text: "تم التسليم", hint: "طلبك وصل. شكرًا ليك.", cls: "done" },
  };

  const STYLE = `
  #op-track{background:hsl(var(--background));border-top:1px solid hsl(var(--border));
    padding:3.5rem 1rem 4rem;font-family:Cairo,ui-sans-serif,system-ui,sans-serif}
  #op-track .op-t-in{max-width:32rem;margin:0 auto;text-align:center}
  #op-track h2{font-family:Anton,Cairo,sans-serif;font-size:1.55rem;letter-spacing:.04em;
    margin:0 0 .4rem;color:hsl(var(--foreground));text-transform:uppercase}
  #op-track .op-t-sub{margin:0 0 1.4rem;font-size:.86rem;color:hsl(var(--muted-foreground));line-height:1.8}
  #op-track form{display:flex;gap:.5rem;justify-content:center;flex-wrap:wrap}
  #op-track input{flex:1 1 12rem;min-width:0;padding:.8rem .9rem;border-radius:.8rem;
    border:1px solid hsl(var(--border));background:hsl(var(--card));color:hsl(var(--foreground));
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1rem;font-weight:700;
    letter-spacing:.14em;text-align:center;text-transform:uppercase}
  #op-track input:focus{outline:2px solid hsl(var(--accent) / .55);outline-offset:1px}
  #op-track button{font-family:inherit;font-size:.9rem;font-weight:800;padding:.8rem 1.2rem;
    border-radius:.8rem;border:1px solid hsl(var(--accent));background:hsl(var(--accent));
    color:hsl(var(--background));cursor:pointer}
  #op-track button[disabled]{opacity:.6;cursor:progress}
  #op-track .op-t-out{margin-top:1.3rem;font-size:.86rem;line-height:1.9;min-height:1.6rem}
  #op-track .op-t-pill{display:inline-block;padding:.4rem 1rem;border-radius:999px;
    font-weight:800;font-size:.9rem}
  #op-track .op-t-pill.new{background:#fbf1dc;color:#9a6b16}
  #op-track .op-t-pill.prep{background:#eef1fb;color:#3b4c9a}
  #op-track .op-t-pill.ship{background:#e8f3fb;color:#1b6a92}
  #op-track .op-t-pill.done{background:#e7f4ec;color:#1f7a4d}
  #op-track .op-t-err{color:#8d2b20}
  #op-track .op-t-times{margin-top:.6rem;color:hsl(var(--muted-foreground));font-size:.78rem}
  `;

  const esc = (s) =>
    String(s == null ? "" : s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );

  const fmt = new Intl.DateTimeFormat("ar-EG-u-nu-latn", {
    dateStyle: "medium",
    timeStyle: "short",
    hour12: true,
    timeZone: "Africa/Cairo",
  });

  function injectStyle() {
    if (document.getElementById("op-track-style")) return;
    const el = document.createElement("style");
    el.id = "op-track-style";
    el.textContent = STYLE;
    document.head.appendChild(el);
  }

  const sec = document.createElement("section");
  sec.id = "op-track";
  sec.setAttribute("dir", "rtl");
  sec.innerHTML =
    '<div class="op-t-in">' +
    "<h2>مراجعة الطلب</h2>" +
    '<p class="op-t-sub">اكتب كود الطلب اللي وصلك بعد الشراء عشان تعرف حالته دلوقتي.</p>' +
    "<form novalidate>" +
    '<input id="op-track-code" dir="ltr" autocomplete="off" spellcheck="false" maxlength="10" ' +
    'placeholder="ABC123" aria-label="كود الطلب" />' +
    "<button type=\"submit\">اعرف حالة الطلب</button>" +
    "</form>" +
    '<div class="op-t-out" aria-live="polite"></div>' +
    "</div>";

  const input = sec.querySelector("#op-track-code");
  const out = sec.querySelector(".op-t-out");
  const submit = sec.querySelector("button");

  function clean(raw) {
    return String(raw || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
  }

  function toDate(v) {
    if (!v) return null;
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }

  function renderMissing() {
    out.innerHTML =
      '<p class="op-t-err">مفيش طلب بالكود ده. اتأكد من الكود اللي وصلك بعد الشراء وجرّب تاني.</p>';
  }

  function renderStatus(data) {
    const meta = LABELS[data.status] || LABELS.new;
    const created = toDate(data.createdAt);
    const updated = toDate(data.updatedAt);
    out.innerHTML =
      '<span class="op-t-pill ' + meta.cls + '">' + esc(meta.text) + "</span>" +
      '<p style="margin:.7rem 0 0">' + esc(meta.hint) + "</p>" +
      '<div class="op-t-times">' +
      (created ? "وقت الطلب: " + esc(fmt.format(created)) : "") +
      (updated && updated.getTime() !== (created ? created.getTime() : -1)
        ? "<br>آخر تحديث: " + esc(fmt.format(updated))
        : "") +
      "</div>";
  }

  async function lookup(code) {
    const { data, error } = await supabase.rpc("track_order", { p_code: code });
    if (error) throw new Error(error.message || "rpc");
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return {
      status: row.status || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
    };
  }

  let busy = false;

  async function check() {
    const code = clean(input.value);
    input.value = code;
    if (code.length !== 6) {
      out.innerHTML = '<p class="op-t-err">الكود 6 حروف أو أرقام. اتأكد منه وجرّب تاني.</p>';
      return;
    }
    if (busy) return;
    busy = true;
    submit.disabled = true;
    out.innerHTML = '<p style="color:hsl(var(--muted-foreground))">بندوّر على الطلب…</p>';
    try {
      const data = await lookup(code);
      if (!data) renderMissing();
      else renderStatus(data);
      try {
        const url = new URL(window.location.href);
        url.hash = "order=" + code;
        window.history.replaceState(null, "", url.toString());
      } catch {}
    } catch {
      out.innerHTML = '<p class="op-t-err">مش قادرين نوصل للطلبات دلوقتي. جرّب تاني بعد شوية.</p>';
    } finally {
      busy = false;
      submit.disabled = false;
    }
  }

  sec.querySelector("form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    check();
  });
  input.addEventListener("input", () => {
    const pos = input.selectionStart;
    const upper = clean(input.value);
    if (upper !== input.value) {
      input.value = upper;
      try {
        input.setSelectionRange(pos, pos);
      } catch {}
    }
  });

  function place() {
    const foot = document.querySelector("footer");
    const parent = foot && foot.parentNode;
    if (parent) {
      if (sec.parentNode !== parent || sec.nextSibling !== foot) parent.insertBefore(sec, foot);
      return true;
    }
    if (!sec.parentNode) document.body.appendChild(sec);
    return false;
  }

  function start() {
    injectStyle();
    let tries = 0;
    if (!place()) {
      const t = window.setInterval(() => {
        tries += 1;
        if (place() || tries > 40) window.clearInterval(t);
      }, 500);
    }
    const obs = new MutationObserver(() => {
      if (!document.contains(sec)) place();
    });
    obs.observe(document.body, { childList: true, subtree: true });

    // A link like #order=ABC123 opens straight on that order.
    const m = String(window.location.hash || "").match(/order=([A-Za-z0-9]{4,12})/);
    if (m) {
      input.value = clean(m[1]);
      check();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
