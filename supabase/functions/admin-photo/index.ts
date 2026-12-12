// Supabase Edge Function: admin-photo
// Hands the signed-in shop owner a short-lived link to one order's ID photo,
// and lets them delete photos when they delete an order.
//
// The id-photos bucket is private and has no read policy for anyone at all:
// not anon, not authenticated. The only way to an image is this function, and
// it answers the admins list only. The service role key never
// leaves the server.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const BUCKET = "id-photos";
const TTL_SECONDS = 300;
const MAX_PATHS = 50;

// The admin page is served from GitHub Pages and from its Vercel mirror, so
// both origins are allowed; the login check still decides.
const ALLOWED_ORIGINS = [
  "https://7lbsaa1.github.io",
  "https://test-tees-store.vercel.app",
];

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

const json = (body: unknown, status = 200, req?: Request) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(req ? corsHeaders(req) : {}),
    },
  });

// A photo is always "<uuid>.jpg" - the order id. Anything else is refused, so
// the caller cannot walk the bucket or reach another object.
const NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/;

// The gateway already checks the JWT signature. This asks the auth server who
// the token belongs to, then answers only an email on the admins list. Adding a
// second admin is one row in public.admins, not a redeploy.
async function isAdmin(req: Request): Promise<boolean> {
  const header = req.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${match[1]}`, apikey: ANON_KEY },
  });
  if (!res.ok) return false;
  const user = await res.json().catch(() => null);
  const email = String(user?.email ?? "").toLowerCase();
  if (!email) return false;
  const list = await fetch(
    `${SUPABASE_URL}/rest/v1/admins?email=eq.${encodeURIComponent(email)}&select=email`,
    { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } },
  );
  if (!list.ok) return false;
  const rows = await list.json().catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true }, 200, req);
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, req);
  if (!SUPABASE_URL || !SERVICE_KEY || !ANON_KEY) {
    return json({ ok: false, error: "not configured" }, 500, req);
  }
  if (!(await isAdmin(req))) return json({ ok: false, error: "forbidden" }, 403, req);

  let body: { path?: unknown; paths?: unknown; action?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "bad json" }, 400, req);
  }

  const raw = Array.isArray(body?.paths) ? body.paths : body?.path ? [body.path] : [];
  const paths = [...new Set(raw.filter((p): p is string => typeof p === "string" && NAME_RE.test(p)))]
    .slice(0, MAX_PATHS);
  if (!paths.length) return json({ ok: false, error: "no valid path" }, 400, req);

  const auth = { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY };

  if (body?.action === "delete") {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
      method: "DELETE",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: paths }),
    });
    return json({ ok: res.ok, deleted: res.ok ? paths : [] }, res.ok ? 200 : 502, req);
  }

  const urls: Record<string, { url: string; expires_in: number }> = {};
  for (const path of paths) {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}/${path}`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn: TTL_SECONDS }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.signedURL) {
      urls[path] = { url: `${SUPABASE_URL}/storage/v1${data.signedURL}`, expires_in: TTL_SECONDS };
    }
  }
  if (!Object.keys(urls).length) return json({ ok: false, error: "no such photo" }, 404, req);
  return json({ ok: true, urls }, 200, req);
});
