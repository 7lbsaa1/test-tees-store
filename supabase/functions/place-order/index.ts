// Supabase Edge Function: place-order
// The only way an order is created. The public page cannot write the orders
// table or the photo bucket any more (migration 0007 revoked both), so every
// order comes through here:
//
//   ticket : the page asks for a short-lived ticket while the buyer is filling
//            the form in. Single use, tied to the caller's IP, stored as a hash.
//   place  : the ticket, the order and the already-compressed ID photo. The
//            counters are checked, the ticket is spent, the fields and the
//            prices are checked against this file's catalog, the photo goes to
//            the private bucket, and the row is inserted with the service role
//            so the existing trigger still sends the Telegram message once.
//
// A buyer sees nothing new: no puzzle, no extra field, no extra screen. A
// scripted caller that skips the ticket, fills the honeypot, or sends a burst
// from one network is refused before a row exists.
//
// The service role key stays here. The browser only holds the anon key.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const BUCKET = "id-photos";
const ALLOWED_ORIGINS = [
  "https://7lbsaa1.github.io",
  "https://test-tees-store.vercel.app",
];

// ---- order limits: every number that throttles an order lives here ----
const LIMITS = {
  // Tickets one IP may ask for. The page asks once when the form opens and
  // again only if that one expired, so a person uses one or two.
  ticketsPerMinute: 4,
  ticketsPerHour: 20,
  ticketsPerDay: 120,
  // Orders one IP may place. Two a minute is already more than a person; the
  // hour and day caps are what a script runs into. Mobile networks in Egypt
  // share addresses (CGNAT), so the hour is deliberately not tiny.
  ordersPerMinute: 2,
  ordersPerHour: 10,
  ordersPerDay: 40,
  // Orders one phone number may place in an hour, whatever the network.
  ordersPerPhonePerHour: 3,
  // How long a ticket lives. Longer than any form takes to fill.
  ticketMinutes: 15,
  // The same buyer pressing the button twice is one order, not two.
  duplicateMinutes: 3,
};

// The prices the shop charges. checkout.js ships the same catalog; if the two
// ever disagree this function is the one that decides, and the page is told to
// reload rather than send an order at a price the shop did not set.
const CATALOG: Record<string, { price: number; name: string }> = {
  "create-never-give-up": { price: 749, name: "كرييت — نيفر جيف أب" },
  "offline-luxury": { price: 699, name: "أوفلاين — الترف الجديد" },
  "nuebe-madroma": { price: 799, name: "نويبي مادرومـا" },
  "stay-humble": { price: 749, name: "ستاي هامبل" },
  "coffee-club": { price: 699, name: "كافيه كلوب" },
};
const SIZES = new Set(["S", "M", "L", "XL", "XXL"]);
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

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

const json = (
  body: unknown,
  status: number,
  req: Request,
  extra: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...corsHeaders(req),
      ...extra,
    },
  });

// The buyer-facing words. They say what happened without naming the machinery.
const MESSAGES = {
  throttled: "استلمنا محاولات كتير من الشبكة دي في وقت قصير. جرّب تاني بعد شوية.",
  blocked: "مش قادرين نستلم الطلب ده. افتح الصفحة من جديد وجرّب تاني.",
  ticket: "التأكيد انتهت صلاحيته. جرّب تبعت الطلب تاني.",
  invalid: "البيانات ناقصة أو فيها حاجة مش مظبوطة. راجعها وجرّب تاني.",
  price: "السعر اتغير من وقت ما فتحت الصفحة. حدّث الصفحة وجرّب تاني.",
  photo: "صورة البطاقة مش مظبوطة. جرّب صورة تانية.",
  server: "مش عارفين نبعت الطلب دلوقتي. جرّب تاني بعد شوية.",
};

function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") ?? "";
  const first = xff.split(",")[0].trim();
  if (first) return first;
  return req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? "";
}

async function rpc(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, body };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Every window for one caller. Returns the wait in seconds when it is over.
async function rateHit(
  ip: string,
  scope: string,
  perMinute: number,
  perHour: number,
  perDay: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const { ok, body } = await rpc("order_rate_hit", {
    p_ip: ip,
    p_scope: scope,
    p_per_minute: perMinute,
    p_per_hour: perHour,
    p_per_day: perDay,
  });
  const row = ok && Array.isArray(body) ? body[0] : null;
  // If the counters cannot be read, the order is refused rather than let
  // through: the limit is the point of the function.
  if (!row) return { allowed: false, retryAfter: 30 };
  return { allowed: !!row.allowed, retryAfter: Number(row.retry_after) || 30 };
}

const digits = (v: unknown) => String(v ?? "").replace(/[^\d+]/g, "");

function normalizePhone(raw: unknown): string | null {
  let p = digits(raw);
  if (p.startsWith("+20")) p = "0" + p.slice(3);
  else if (p.startsWith("0020")) p = "0" + p.slice(4);
  else if (p.startsWith("20") && p.length === 12) p = "0" + p.slice(2);
  if (!/^01[0125]\d{8}$/.test(p)) return null;
  return p;
}

const oneLine = (v: unknown, max: number) =>
  String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

type IncomingItem = { id?: unknown; size?: unknown; qty?: unknown };

// The order as the shop will store it: names and prices come from this file,
// never from the caller, and the total is the sum of them.
function buildOrder(raw: Record<string, unknown>) {
  const name = oneLine(raw.name, 80);
  const phone = normalizePhone(raw.phone);
  const city = oneLine(raw.city, 40);
  const address = oneLine(raw.address, 400);
  const notes = oneLine(raw.notes, 300);

  if (name.length < 3) return { error: "invalid" as const };
  if (!phone) return { error: "invalid" as const };
  if (city.length < 2) return { error: "invalid" as const };
  if (address.length < 10) return { error: "invalid" as const };

  const incoming = Array.isArray(raw.items) ? (raw.items as IncomingItem[]) : [];
  if (incoming.length < 1 || incoming.length > 15) return { error: "invalid" as const };

  const items: { id: string; name: string; size: string; qty: number; price: number }[] = [];
  for (const it of incoming) {
    const id = String(it?.id ?? "");
    const product = CATALOG[id];
    if (!product) return { error: "invalid" as const };
    const size = String(it?.size ?? "").toUpperCase();
    if (!SIZES.has(size)) return { error: "invalid" as const };
    const qty = Math.round(Number(it?.qty));
    if (!Number.isFinite(qty) || qty < 1 || qty > 99) return { error: "invalid" as const };
    items.push({ id, name: product.name, size, qty, price: product.price });
  }

  const total = items.reduce((sum, it) => sum + it.price * it.qty, 0);
  if (total <= 0 || total > 200000) return { error: "invalid" as const };
  // The page sends what it showed the buyer; anything else is a stale page.
  if (Number(raw.total) !== total || Number(raw.subtotal) !== total) {
    return { error: "price" as const };
  }

  return { name, phone, city, address, notes, items, total };
}

function decodePhoto(raw: unknown): Uint8Array | null {
  if (typeof raw !== "string" || !raw) return null;
  const b64 = raw.replace(/^data:image\/jpeg;base64,/, "");
  if (b64.length > MAX_PHOTO_BYTES * 1.4) return null;
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  if (bin.length > MAX_PHOTO_BYTES) return null;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // A JPEG starts FF D8 FF. Anything else is not the photo the page made.
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  return bytes;
}

async function uploadPhoto(path: string, bytes: Uint8Array): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(path)}`,
    {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "image/jpeg",
        "x-upsert": "false",
      },
      body: bytes,
    },
  );
  return res.ok;
}

async function deletePhoto(path: string) {
  await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(path)}`, {
    method: "DELETE",
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
}

// The same buyer pressing twice (or a retry after a dropped connection) should
// end up with the order that already exists, not a second one. The stored items
// come back from jsonb with their keys reordered, so the comparison is a
// signature (id, size, quantity) rather than the raw JSON.
function signature(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items
    .map((it) => {
      const o = it as { id?: unknown; size?: unknown; qty?: unknown };
      return `${String(o?.id ?? "")}/${String(o?.size ?? "")}/${Number(o?.qty)}`;
    })
    .sort()
    .join(",");
}

async function findDuplicate(phone: string, items: unknown, total: number) {
  const since = new Date(Date.now() - LIMITS.duplicateMinutes * 60 * 1000).toISOString();
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/orders?select=ref,items,total&customer_phone=eq.${phone}` +
      `&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=5`,
    { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } },
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  if (!Array.isArray(rows)) return null;
  const wanted = signature(items);
  for (const row of rows) {
    if (Number(row.total) === total && signature(row.items) === wanted) {
      return String(row.ref ?? "") || null;
    }
  }
  return null;
}

async function insertOrder(row: Record<string, unknown>) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/orders?select=id,ref`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(row),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, detail: JSON.stringify(body ?? {}).slice(0, 200) };
  const created = Array.isArray(body) ? body[0] : body;
  if (!created?.id) return { ok: false, detail: "no row" };
  return { ok: true, id: String(created.id), ref: String(created.ref ?? "") };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true }, 200, req);
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, req);
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return json({ ok: false, error: "not configured", message: MESSAGES.server }, 500, req);
  }

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json({ ok: false, error: "invalid", message: MESSAGES.invalid }, 400, req);
  }

  const ip = clientIp(req);
  if (!ip) return json({ ok: false, error: "blocked", message: MESSAGES.blocked }, 403, req);
  const action = String(payload.action ?? "");

  // ---- a ticket for the form the buyer is already filling in ----
  if (action === "ticket") {
    const gate = await rateHit(
      ip,
      "ticket",
      LIMITS.ticketsPerMinute,
      LIMITS.ticketsPerHour,
      LIMITS.ticketsPerDay,
    );
    if (!gate.allowed) {
      return json(
        { ok: false, error: "throttled", message: MESSAGES.throttled, retry_after: gate.retryAfter },
        429,
        req,
        { "retry-after": String(gate.retryAfter) },
      );
    }

    const token = randomToken();
    const res = await fetch(`${SUPABASE_URL}/rest/v1/order_tickets`, {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        token_hash: await sha256Hex(token),
        ip,
        expires_at: new Date(Date.now() + LIMITS.ticketMinutes * 60 * 1000).toISOString(),
      }),
    });
    if (!res.ok) {
      return json({ ok: false, error: "server", message: MESSAGES.server }, 500, req);
    }
    return json(
      { ok: true, ticket: token, expires_in: LIMITS.ticketMinutes * 60 },
      200,
      req,
    );
  }

  // ---- the order itself ----
  if (action !== "place") {
    return json({ ok: false, error: "invalid", message: MESSAGES.invalid }, 400, req);
  }

  const gate = await rateHit(
    ip,
    "order",
    LIMITS.ordersPerMinute,
    LIMITS.ordersPerHour,
    LIMITS.ordersPerDay,
  );
  if (!gate.allowed) {
    return json(
      { ok: false, error: "throttled", message: MESSAGES.throttled, retry_after: gate.retryAfter },
      429,
      req,
      { "retry-after": String(gate.retryAfter) },
    );
  }

  // A field a person cannot see and does not fill. Anything in it came from
  // something reading the page rather than using it.
  if (String(payload.hp ?? "").trim() !== "") {
    return json({ ok: false, error: "blocked", message: MESSAGES.blocked }, 403, req);
  }

  const ticket = String(payload.ticket ?? "").trim();
  if (!ticket) {
    return json({ ok: false, error: "ticket", message: MESSAGES.ticket }, 403, req);
  }
  const spent = await rpc("order_ticket_use", {
    p_token_hash: await sha256Hex(ticket),
    p_ip: ip,
  });
  const spentRow = spent.ok && Array.isArray(spent.body) ? spent.body[0] : null;
  if (!spentRow || !spentRow.ok) {
    return json({ ok: false, error: "ticket", message: MESSAGES.ticket }, 403, req);
  }

  const order = buildOrder(payload);
  if ("error" in order) {
    return json(
      { ok: false, error: order.error, message: MESSAGES[order.error] },
      order.error === "price" ? 409 : 400,
      req,
    );
  }

  const photo = decodePhoto(payload.photo);
  if (!photo) return json({ ok: false, error: "photo", message: MESSAGES.photo }, 400, req);

  const phoneGate = await rateHit(
    order.phone,
    "phone",
    LIMITS.ordersPerPhonePerHour,
    LIMITS.ordersPerPhonePerHour,
    LIMITS.ordersPerPhonePerHour * 8,
  );
  if (!phoneGate.allowed) {
    return json(
      { ok: false, error: "throttled", message: MESSAGES.throttled, retry_after: phoneGate.retryAfter },
      429,
      req,
      { "retry-after": String(phoneGate.retryAfter) },
    );
  }

  const duplicate = await findDuplicate(order.phone, order.items, order.total);
  if (duplicate) {
    return json({ ok: true, ref: duplicate, duplicate: true }, 200, req);
  }

  const id = crypto.randomUUID();
  const photoPath = `${id}.jpg`;
  if (!(await uploadPhoto(photoPath, photo))) {
    return json({ ok: false, error: "photo", message: MESSAGES.photo }, 400, req);
  }

  const inserted = await insertOrder({
    id,
    customer_name: order.name,
    customer_phone: order.phone,
    customer_city: order.city,
    customer_address: order.address,
    customer_notes: order.notes,
    items: order.items,
    subtotal: order.total,
    total: order.total,
    photo_path: photoPath,
  });

  if (!inserted.ok) {
    // No row, so the photo would be litter nobody can reach.
    await deletePhoto(photoPath);
    console.error("[place-order] insert failed", inserted.detail);
    return json({ ok: false, error: "server", message: MESSAGES.server }, 500, req);
  }

  return json({ ok: true, id: inserted.id, ref: inserted.ref }, 200, req);
});
