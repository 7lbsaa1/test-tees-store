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
//
// The service role key stays here. The browser only ever holds the anon key.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const ALLOWED_ORIGINS = [
  "https://7lbsaa1.github.io",
  "https://test-tees-store.vercel.app",
];

const PASSWORD_LIMIT = 5;      // wrong passwords before a lock
const IP_LIMIT = 15;           // wrong passwords from one IP, across emails
const OTP_TRIES = 5;           // wrong codes before the pending login dies
const OTP_SENDS = 5;           // codes per 15 minutes
const PENDING_MINUTES = 20;    // how long a started login may wait for its code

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

const json = (body: unknown, status = 200, req: Request) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...corsHeaders(req),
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

function parseAgent(ua: string): { device: string; browser: string; os: string } {
  const s = ua.toLowerCase();
  let os = "";
  if (/windows nt/.test(s)) os = "Windows";
  else if (/android/.test(s)) os = "Android";
  else if (/iphone|ipod/.test(s)) os = "iOS";
  else if (/ipad/.test(s)) os = "iPadOS";
  else if (/mac os x|macintosh/.test(s)) os = "macOS";
  else if (/cros/.test(s)) os = "ChromeOS";
  else if (/linux/.test(s)) os = "Linux";

  let device = "desktop";
  if (/ipad/.test(s) || (/android/.test(s) && !/mobile/.test(s))) device = "tablet";
  else if (/iphone|ipod/.test(s)) device = "iphone";
  else if (/android/.test(s) && /mobile/.test(s)) device = "android";
  else if (/mobile/.test(s)) device = "phone";

  let browser = "";
  if (/edg\//.test(s)) browser = "Edge";
  else if (/opr\/|opera/.test(s)) browser = "Opera";
  else if (/samsungbrowser/.test(s)) browser = "Samsung Internet";
  else if (/firefox|fxios/.test(s)) browser = "Firefox";
  else if (/chrome|crios/.test(s)) browser = "Chrome";
  else if (/safari/.test(s)) browser = "Safari";

  return { device, browser, os };
}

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
const badCredentials = (remaining: number) =>
  "الإيميل أو الباسورد غلط." +
  (remaining > 0 ? ` فاضل ${remaining} محاولات قبل القفل.` : "") +
  " خد بالك: المحاولات الغلط المتكررة هتقفل الحساب مؤقتاً.";

const lockedBody = (seconds: number, level: number) => {
  const mins = Math.max(1, Math.ceil(seconds / 60));
  return {
    ok: false,
    error: "locked",
    retry_after: seconds,
    lock_level: level,
    message:
      `الحساب مقفول مؤقتاً بعد ${PASSWORD_LIMIT} محاولات غلط. ` +
      `جرّب تاني بعد ${mins} دقيقة` +
      (level >= 2 ? " (القفل بقى ساعة بعد المحاولات المتكررة)." : "."),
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

async function fail(key: string, limit: number): Promise<{ locked: number; level: number }> {
  const { ok, body } = await rpc("admin_fail", { p_key: key, p_limit: limit });
  const row = ok && Array.isArray(body) ? body[0] : null;
  if (!row) return { locked: 0, level: 0 };
  const state = await lockState(key);
  return { locked: state.seconds, level: state.level };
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
async function recordDevice(req: Request, email: string, session: Record<string, any>) {
  const claims = jwtPayload(String(session.access_token ?? ""));
  const sessionId = (claims.session_id as string) ?? "";
  if (!sessionId) return false;
  const ip = clientIp(req);
  const ua = req.headers.get("user-agent") ?? "";
  const agent = parseAgent(ua);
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
      city: where.city,
      region: where.region,
      country: where.country,
      country_code: where.country_code,
      isp: where.isp,
    }),
  });
  return res.ok;
}

// ---------- actions ----------

async function start(req: Request, email: string, password: string) {
  if (!EMAIL_RE.test(email) || !password) {
    return json({ ok: false, error: "input", message: "اكتب الإيميل والباسورد." }, 400, req);
  }

  const ipKey = `ip:${clientIp(req)}`;
  for (const key of [`email:${email}`, ipKey]) {
    const state = await lockState(key);
    if (state.seconds > 0) return json(lockedBody(state.seconds, state.level), 423, req);
  }

  if (!(await adminExists(email))) {
    // An account that is not an admin costs the same time and says the same
    // thing as a wrong password.
    await new Promise((r) => setTimeout(r, 350));
    const f = await fail(`email:${email}`, PASSWORD_LIMIT);
    if (f.locked > 0) return json(lockedBody(f.locked, f.level), 423, req);
    const left = Math.max(0, PASSWORD_LIMIT - (await failCount(`email:${email}`)));
    return json({ ok: false, error: "bad_credentials", remaining: left, message: badCredentials(left) }, 401, req);
  }

  const tokenRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (!tokenRes.ok) {
    const f = await fail(`email:${email}`, PASSWORD_LIMIT);
    await fail(ipKey, IP_LIMIT);
    if (f.locked > 0) return json(lockedBody(f.locked, f.level), 423, req);
    const left = Math.max(0, PASSWORD_LIMIT - (await failCount(`email:${email}`)));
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

async function verify(req: Request, email: string, code: string) {
  const ipKey = `ip:${clientIp(req)}`;
  const emailLock = await lockState(`email:${email}`);
  if (emailLock.seconds > 0) return json(lockedBody(emailLock.seconds, emailLock.level), 423, req);
  const ipLock = await lockState(ipKey);
  if (ipLock.seconds > 0) return json(lockedBody(ipLock.seconds, ipLock.level), 423, req);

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
      const f = await fail(`email:${email}`, PASSWORD_LIMIT);
      if (f.locked > 0) return json(lockedBody(f.locked, f.level), 423, req);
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
  const recorded = await recordDevice(req, email, session);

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
async function attach(req: Request) {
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

  const recorded = await recordDevice(req, email, { access_token: match[1], user });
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true }, 200, req);
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, req);
  if (!SUPABASE_URL || !SERVICE_KEY || !ANON_KEY) {
    return json({ ok: false, error: "not configured" }, 500, req);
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

  try {
    if (action === "start") return await start(req, email, password);
    if (action === "verify") return await verify(req, email, code);
    if (action === "attach") return await attach(req);
    if (action === "revoke") return await revoke(req, String(body?.session_id ?? ""));
    if (action === "delete_device") return await deleteDevice(req, String(body?.session_id ?? ""));
    return json({ ok: false, error: "action" }, 400, req);
  } catch (err) {
    console.error("admin-login", action, err);
    return json({ ok: false, error: "server", message: "حصلت مشكلة في السيرفر. جرب تاني." }, 500, req);
  }
});
