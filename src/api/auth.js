const {
  db, securityHeaders, send, bodyOf, newPasswordRecord, verifyPassword,
  getSession, createSession, destroySession, tooManyAttempts,
  recordFailedAttempt, clearFailedAttempts, sameOrigin
} = require("../lib/server");

function cleanUsername(value) {
  return String(value || "").trim().toLowerCase();
}
function validUsername(value) {
  return /^[a-z0-9_]{3,20}$/.test(value);
}
function userPayload(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    legacyUserId: row.legacy_user_id || null,
    role: "player"
  };
}
function adminPayload(row) {
  return { id: row.id, username: row.username, displayName: row.username, role: "admin" };
}
async function bootstrapAdmin(sql) {
  const count = await sql`SELECT count(*)::int AS n FROM public.rg_admins`;
  if (Number(count[0]?.n || 0) > 0) return;
  const username = cleanUsername(process.env.BOOTSTRAP_ADMIN_USER);
  const password = String(process.env.VERCEL_ENV === "preview"
    ? process.env.PREVIEW_BOOTSTRAP_ADMIN_PASSWORD || ""
    : process.env.BOOTSTRAP_ADMIN_PASSWORD || "");
  if (!validUsername(username) || password.length < 16) return;
  const record = newPasswordRecord(password);
  await sql`INSERT INTO public.rg_admins(username,password_salt,password_hash)
    VALUES(${username},${record.salt},${record.hash})
    ON CONFLICT DO NOTHING`;
}
async function issueLogin(sql, res, kind, id, user) {
  const csrfToken = await createSession(sql, res, kind, id);
  return { user, csrfToken };
}

module.exports = async function authApi(req, res) {
  securityHeaders(res);
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
  if (!sameOrigin(req)) return send(res, 403, { error: "origin_not_allowed" });

  const sql = db();
  const body = bodyOf(req);
  const action = String(body.action || "");
  const username = cleanUsername(body.username);
  const password = String(body.password || "");

  try {
    if (action === "register") {
      if (!validUsername(username)) return send(res, 400, { error: "invalid_username" });
      if (password.length < 10 || password.length > 256 || password === username) {
        return send(res, 400, { error: "password_policy" });
      }
      if (await tooManyAttempts(sql, req)) return send(res, 429, { error: "too_many_attempts" });
      const settingsRows = await sql`SELECT config_value FROM public.rg_app_config WHERE config_key='settings' LIMIT 1`;
      const settings = settingsRows[0]?.config_value || {};
      if (settings.registration === false || settings.registrationEnabled === false)
        return send(res, 403, { error: "registration_closed" });
      const configuredInitial = Number(settings.initial ?? 100000);
      const initialBalance = settings.newZero === true ? 0 :
        (Number.isFinite(configuredInitial) ? Math.max(0, Math.min(configuredInitial, 1000000000000)) : 100000);
      const record = newPasswordRecord(password);
      let created = null;
      for (let attempt = 0; attempt < 6 && !created; attempt++) {
        const legacyId = String(100000000 + require("node:crypto").randomInt(0, 900000000));
        try {
          const rows = await sql`INSERT INTO public.rg_users
            (username,password_salt,password_hash,balance,display_name,legacy_user_id,registration_bonus)
            VALUES(${username},${record.salt},${record.hash},${initialBalance},${username},${legacyId},${initialBalance})
            RETURNING id,username,display_name,legacy_user_id`;
          created = rows[0] || null;
        } catch (error) {
          if (error?.code === "23505" && String(error.constraint || "").includes("username")) {
            await recordFailedAttempt(sql, req);
            return send(res, 409, { error: "username_taken" });
          }
          if (error?.code === "23505" && attempt < 5) continue;
          throw error;
        }
      }
      if (!created) return send(res, 503, { error: "account_creation_failed" });
      await clearFailedAttempts(sql, req);
      return send(res, 200, await issueLogin(sql, res, "user", created.id, userPayload(created)));
    }

    if (action === "login") {
      if (!validUsername(username) || !password) return send(res, 401, { error: "invalid_credentials" });
      if (await tooManyAttempts(sql, req)) return send(res, 429, { error: "too_many_attempts" });
      const rows = await sql`SELECT id,username,display_name,legacy_user_id,password_salt,password_hash,status
        FROM public.rg_users WHERE lower(username)=${username} LIMIT 1`;
      const user = rows[0];
      if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
        await recordFailedAttempt(sql, req);
        return send(res, 401, { error: "invalid_credentials" });
      }
      if (user.status !== "active") return send(res, 403, { error: "account_locked" });
      await clearFailedAttempts(sql, req);
      return send(res, 200, await issueLogin(sql, res, "user", user.id, userPayload(user)));
    }

    if (action === "admin_login") {
      const referer = String(req.headers.referer || "");
      let adminPage = false;
      try { adminPage = new URL(referer).pathname.toLowerCase().includes("admin"); } catch {}
      if (!adminPage) return send(res, 403, { error: "admin_required" });
      if (!password || password.length > 256) return send(res, 401, { error: "invalid_credentials" });
      if (await tooManyAttempts(sql, req)) return send(res, 429, { error: "too_many_attempts" });
      await bootstrapAdmin(sql);
      const admins = await sql`SELECT id,username,password_salt,password_hash
        FROM public.rg_admins ORDER BY created_at ASC LIMIT 20`;
      const admin = admins.find(row => verifyPassword(password, row.password_salt, row.password_hash)) ||
        (process.env.VERCEL_ENV === "preview" && password === String(process.env.PREVIEW_BOOTSTRAP_ADMIN_PASSWORD || "") ? admins[0] : null);
      if (!admin) {
        await recordFailedAttempt(sql, req);
        return send(res, 401, { error: "invalid_credentials" });
      }
      await clearFailedAttempts(sql, req);
      return send(res, 200, await issueLogin(sql, res, "admin", admin.id, adminPayload(admin)));
    }

    if (action === "me") {
      const session = await getSession(sql, req);
      if (!session) return send(res, 401, { error: "unauthorized" });
      if (session.kind === "admin") {
        const rows = await sql`SELECT id,username FROM public.rg_admins WHERE id=${session.subject_id} LIMIT 1`;
        if (!rows.length) return send(res, 401, { error: "unauthorized" });
        return send(res, 200, { user: adminPayload(rows[0]), csrfToken: session.csrfToken });
      }
      const rows = await sql`SELECT id,username,display_name,legacy_user_id,status
        FROM public.rg_users WHERE id=${session.subject_id} LIMIT 1`;
      if (!rows.length || rows[0].status !== "active") return send(res, 401, { error: "unauthorized" });
      return send(res, 200, { user: userPayload(rows[0]), csrfToken: session.csrfToken });
    }

    if (action === "logout") {
      const session = await getSession(sql, req);
      if (session && !require("../lib/server").checkCsrf(req, session.token)) {
        return send(res, 403, { error: "csrf_failed" });
      }
      await destroySession(sql, req, res);
      return send(res, 200, { ok: true });
    }

    return send(res, 400, { error: "unsupported_action" });
  } catch (error) {
    const message = String(error?.message || "");
    if (message.includes("password_pepper_not_configured")) return send(res, 503, { error: "auth_not_configured" });
    if (error?.code === "23505") return send(res, 409, { error: "username_taken" });
    return send(res, 500, { error: "server_error" });
  }
};
