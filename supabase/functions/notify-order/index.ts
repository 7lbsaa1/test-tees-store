// Supabase Edge Function: notify-order
// Called by a database trigger (and by a retry cron) when an order row is created.
// Sends the order to the shop owner's Telegram chat, with the buyer's ID photo,
// then deletes the photo from storage so it lives nowhere except Telegram.

const TELEGRAM_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";
const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BUCKET = "id-photos";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type Item = { name?: string; size?: string; qty?: number; price?: number };
type Order = {
  id: string;
  ref?: string;
  customer_name?: string;
  customer_phone?: string;
  customer_city?: string;
  customer_address?: string;
  customer_notes?: string;
  items?: Item[];
  total?: number;
  photo_path?: string | null;
  telegram_status?: string;
};

function caption(o: Order): string {
  const lines: string[] = [];
  lines.push("<b>أوردر جديد — OVERPRINT</b>");
  if (o.ref) lines.push("#" + o.ref);
  lines.push("");
  lines.push("الاسم: " + esc(o.customer_name));
  lines.push("الموبايل: " + esc(o.customer_phone));
  lines.push("المحافظة: " + esc(o.customer_city));
  lines.push("العنوان: " + esc(o.customer_address));
  if (o.customer_notes) lines.push("ملاحظات: " + esc(o.customer_notes));
  lines.push("");
  for (const it of o.items ?? []) {
    const qty = Number(it.qty) || 0;
    const price = Number(it.price) || 0;
    lines.push(
      "• " + esc(it.name) + " · " + esc(it.size) + " × " + qty + " = " + qty * price + " ج.م",
    );
  }
  lines.push("");
  lines.push("الإجمالي: " + (Number(o.total) || 0) + " ج.م");
  const text = lines.join("\n");
  // Telegram caps a photo caption at 1024 characters.
  return text.length > 1000 ? text.slice(0, 995) + "\n…" : text;
}

function keyboard(phone?: string) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (!/^01[0125][0-9]{8}$/.test(digits)) return undefined;
  const intl = "2" + digits.replace(/^0/, "");
  return {
    inline_keyboard: [[
      { text: "واتساب العميل", url: "https://wa.me/" + intl },
      { text: "افتح في تيليجرام", url: "tg://resolve?phone=" + intl },
    ]],
  };
}

async function storageDownload(path: string): Promise<Blob | null> {
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(path)}`,
    { headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY } },
  );
  if (!res.ok) return null;
  return await res.blob();
}

async function storageDelete(path: string): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(path)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY } },
  );
  return res.ok;
}

async function markOrder(id: string, patch: Record<string, unknown>) {
  await fetch(`${SUPABASE_URL}/rest/v1/orders?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(patch),
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
  if (!WEBHOOK_SECRET || req.headers.get("x-webhook-secret") !== WEBHOOK_SECRET) {
    return json({ ok: false, error: "forbidden" }, 403);
  }
  if (!TELEGRAM_TOKEN || !CHAT_ID) return json({ ok: false, error: "not configured" }, 500);

  let payload: { record?: Order };
  try {
    payload = await req.json();
  } catch {
    return json({ ok: false, error: "bad json" }, 400);
  }
  const order = payload?.record;
  if (!order?.id) return json({ ok: false, error: "no record" }, 400);
  if (order.telegram_status === "sent") return json({ ok: true, skipped: "already sent" });

  const text = caption(order);
  const markup = keyboard(order.customer_phone);
  let sent = false;
  let messageId = 0;
  let detail = "";
  let photoSent = false;

  const photo = order.photo_path ? await storageDownload(order.photo_path) : null;
  if (photo && photo.size > 0) {
    const form = new FormData();
    form.append("chat_id", CHAT_ID);
    form.append("caption", text);
    form.append("parse_mode", "HTML");
    if (markup) form.append("reply_markup", JSON.stringify(markup));
    form.append("photo", photo, "id.jpg");
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendPhoto`, {
      method: "POST",
      body: form,
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body?.ok) {
      sent = true;
      photoSent = true;
      messageId = body.result?.message_id ?? 0;
    } else {
      detail = "sendPhoto " + res.status + " " + (body?.description ?? "");
    }
  }

  if (!sent) {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: CHAT_ID,
        text: photo ? text + "\n\n(صورة البطاقة مش راضية تتبعت)" : text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(markup ? { reply_markup: markup } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body?.ok) {
      sent = true;
      messageId = body.result?.message_id ?? 0;
    } else {
      detail = (detail + " sendMessage " + res.status + " " + (body?.description ?? "")).trim();
    }
  }

  if (sent) {
    // The photo is only meant to live in the shop owner's Telegram chat.
    if (order.photo_path) await storageDelete(order.photo_path);
    await markOrder(order.id, {
      telegram_status: "sent",
      telegram_sent_at: new Date().toISOString(),
      telegram_message_id: messageId || null,
    });
    return json({ ok: true, sent: true, photo: photoSent, message_id: messageId });
  }

  await markOrder(order.id, { telegram_status: "failed" });
  return json({ ok: false, error: detail || "telegram failed" }, 502);
});
