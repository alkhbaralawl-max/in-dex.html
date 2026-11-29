const crypto = require("node:crypto");
const { neon } = require("@neondatabase/serverless");

let sqlClient;
const PREVIEW_NEON_HOST = "ep-divine-scene-ba276axk-pooler.c-8.eu-central-1.aws.neon.tech";
function db() {
  if (!process.env.DATABASE_URL) throw new Error("database_not_configured");
  if (!sqlClient) {
    let connection = process.env.DATABASE_URL;
    // Preview deployments must never write to the production Neon branch.
    // The preview endpoint shares the project's cloned role credentials.
    if (process.env.VERCEL_ENV === "preview") {
      connection = connection.replace(/@[^/]+/, "@" + PREVIEW_NEON_HOST);
      if (!connection.includes("@" + PREVIEW_NEON_HOST + "/")) {
        throw new Error("preview_database_route_failed");
      }
    }
    sqlClient = neon(connection);
  }
  return sqlClient;
}
function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Vary", "Origin");
}
function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}
function bodyOf(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body || "{}"); } catch { return {}; }
  }
  return {};
}
function pepper() {
  return String(process.env.VERCEL_ENV === "preview"
    ? process.env.PREVIEW_PASSWORD_PEPPER || ""
    : process.env.PASSWORD_PEPPER || "");
}
function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}
function hmac(value) {
  return crypto.createHmac("sha256", pepper()).update(String(value)).digest("hex");
}
function hashPassword(password, salt) {
  if (!pepper()) throw new Error("password_pepper_not_configured");
  return crypto.scryptSync(String(password) + pepper(), String(salt), 64).toString("hex");
}
function verifyPassword(password, salt, expected) {
  try {
    const actual = Buffer.from(hashPassword(password, salt), "hex");
    const stored = Buffer.from(String(expected || ""), "hex");
    return actual.length === stored.length && actual.length > 0 && crypto.timingSafeEqual(actual, stored);
  } catch { return false; }
}
function newPasswordRecord(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: hashPassword(password, salt) };
}
function cookieToken(req) {
  const raw = String(req.headers.cookie || "");
  const part = raw.split(";").map(x => x.trim()).find(x => x.startsWith("rg_session="));
  if (!part) return "";
  try { return decodeURIComponent(part.slice("rg_session=".length)); } catch { return ""; }
}
function setSessionCookie(res, token, maxAge = 43200) {
  res.setHeader("Set-Cookie", "rg_session=" + encodeURIComponent(token) +
    "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + maxAge);
}
function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "rg_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
}
function csrfFor(token) {
  return hmac("csrf:" + token);
}
function constantEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}
function checkCsrf(req, token) {
  return constantEqual(req.headers["x-csrf-token"], csrfFor(token));
}
function sameOrigin(req) {
  const origin = String(req.headers.origin || "");
  if (!origin) return true;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0].trim().toLowerCase();
  try { return new URL(origin).host.toLowerCase() === host; }
  catch { return false; }
}
async function getSession(sql, req) {
  const token = cookieToken(req);
  if (!token) return null;
  const tokenHash = sha256(token);
  const rows = await sql`SELECT token_hash, kind, subject_id, expires_at
    FROM public.rg_sessions
    WHERE token_hash=${tokenHash} AND expires_at > now()
    LIMIT 1`;
  if (!rows.length) return null;
  return { ...rows[0], token, csrfToken: csrfFor(token) };
}
async function createSession(sql, res, kind, subjectId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = sha256(token);
  await sql`DELETE FROM public.rg_sessions WHERE expires_at <= now()`;
  await sql`INSERT INTO public.rg_sessions(token_hash,kind,subject_id,expires_at)
    VALUES(${tokenHash},${kind},${subjectId},now()+interval '12 hours')`;
  setSessionCookie(res, token);
  return csrfFor(token);
}
async function destroySession(sql, req, res) {
  const token = cookieToken(req);
  if (token) await sql`DELETE FROM public.rg_sessions WHERE token_hash=${sha256(token)}`;
  clearSessionCookie(res);
}
function clientIpHash(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = forwarded || String(req.socket?.remoteAddress || "unknown");
  return hmac("ip:" + ip);
}
async function tooManyAttempts(sql, req) {
  const ipHash = clientIpHash(req);
  const rows = await sql`SELECT count(*)::int AS n FROM public.rg_login_attempts
    WHERE ip_hash=${ipHash} AND created_at > now()-interval '15 minutes'`;
  return Number(rows[0]?.n || 0) >= 10;
}
async function recordFailedAttempt(sql, req) {
  const ipHash = clientIpHash(req);
  await sql`INSERT INTO public.rg_login_attempts(ip_hash) VALUES(${ipHash})`;
}
async function clearFailedAttempts(sql, req) {
  const ipHash = clientIpHash(req);
  await sql`DELETE FROM public.rg_login_attempts WHERE ip_hash=${ipHash}`;
}
function uuid(value) {
  const s = String(value || "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s) ? s : "";
}
function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
function errorCode(error) {
  const m = String(error?.message || error || "");
  if (m.includes("insufficient_balance")) return "insufficient_virtual_balance";
  if (m.includes("active_game_exists")) return "active_game_exists";
  if (m.includes("account_locked")) return "account_locked";
  if (m.includes("user_not_found")) return "user_not_found";
  if (m.includes("admin_required")) return "admin_required";
  if (m.includes("invalid_bet") || m.includes("invalid_amount")) return "invalid_amount";
  if (m.includes("bet_out_of_range")) return "bet_out_of_range";
  if (m.includes("username_taken") || error?.code === "23505") return "username_taken";
  if (m.includes("round_version_conflict")) return "round_version_conflict";
  if (m.includes("credit_request_not_found")) return "credit_request_not_found";
  if (m.includes("active_game_not_found")) return "active_game_not_found";
  if (m.includes("legacy_user_id_taken")) return "legacy_user_id_taken";
  if (m.includes("invalid_legacy_user_id")) return "invalid_legacy_user_id";
  if (m.includes("invalid_move")) return "invalid_move";
  if (m.includes("invalid_cashout")) return "invalid_cashout";
  return "server_error";
}
module.exports = {
  db, securityHeaders, send, bodyOf, pepper, sha256, hmac, hashPassword,
  verifyPassword, newPasswordRecord, cookieToken, setSessionCookie,
  clearSessionCookie, csrfFor, checkCsrf, sameOrigin, getSession,
  createSession, destroySession, tooManyAttempts, recordFailedAttempt,
  clearFailedAttempts, uuid, money, errorCode
};
