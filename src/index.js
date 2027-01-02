// src/index.js — vote.jerseyproduce.com
// Worker: static assets from ./public + JSON API under /api/*

const VOTER_COOKIE = "jp_voter";
const VOTER_COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year

// Best-effort, per-isolate rate limit. Not a substitute for a WAF rule.
const rateBuckets = new Map();
const RATE_LIMIT = { windowMs: 60_000, max: 10 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      return await route(request, env, url);
    } catch (err) {
      console.error("unhandled", err);
      return json({ error: "server_error" }, 500);
    }
  },
};

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "/api/entries") return getEntries(request, env);
  if (method === "POST" && path === "/api/vote") return postVote(request, env);
  if (method === "GET" && path === "/api/results") return getResults(request, env);

  // Admin
  if (path.startsWith("/api/admin/")) {
    if (!isAdmin(request, env)) return json({ error: "unauthorized" }, 401);

    if (method === "POST" && path === "/api/admin/entries") return adminCreateEntry(request, env);
    if (method === "PATCH" && /^\/api\/admin\/entries\/\d+$/.test(path)) {
      return adminUpdateEntry(request, env, Number(path.split("/").pop()));
    }
    if (method === "POST" && path === "/api/admin/settings") return adminUpdateSettings(request, env);
  }

  return json({ error: "not_found" }, 404);
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

async function getEntries(request, env) {
  const votingOpen = await getSetting(env, "voting_open", "1");
  const resultsPublic = await getSetting(env, "results_public", "1");

  const { results } = await env.DB.prepare(
    `SELECT e.id, e.slug, e.name, e.description, e.image_url, e.display_order,
            (SELECT COUNT(*) FROM votes v WHERE v.entry_id = e.id) AS votes
       FROM entries e
      WHERE e.active = 1
      ORDER BY e.display_order ASC, e.name ASC`
  ).all();

  const voterHash = await currentVoterHash(request, env);
  let hasVoted = false;
  if (voterHash) {
    const row = await env.DB.prepare("SELECT 1 AS ok FROM votes WHERE voter_hash = ?")
      .bind(voterHash)
      .first();
    hasVoted = Boolean(row);
  }

  return json({
    voting_open: votingOpen === "1",
    results_public: resultsPublic === "1",
    has_voted: hasVoted,
    entries: results.map((e) => ({
      id: e.id,
      slug: e.slug,
      name: e.name,
      description: e.description,
      image_url: e.image_url,
      votes: resultsPublic === "1" ? e.votes : null,
    })),
  });
}

async function postVote(request, env) {
  const ip = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  if (!allowRequest(ip)) return json({ error: "rate_limited" }, 429);

  if ((await getSetting(env, "voting_open", "1")) !== "1") {
    return json({ error: "voting_closed" }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const entryId = Number(body?.entry_id);
  if (!Number.isInteger(entryId) || entryId <= 0) {
    return json({ error: "invalid_entry" }, 400);
  }

  const entry = await env.DB.prepare("SELECT id FROM entries WHERE id = ? AND active = 1")
    .bind(entryId)
    .first();
  if (!entry) return json({ error: "unknown_entry" }, 404);

  // Identify the visitor: reuse an existing cookie token, or mint a new one.
  let token = readCookie(request, VOTER_COOKIE);
  let setCookie = null;
  if (!token) {
    token = crypto.randomUUID();
    setCookie = `${VOTER_COOKIE}=${token}; Path=/; Max-Age=${VOTER_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax; Secure`;
  }

  const voterHash = await sha256Hex(`${token}:${env.VOTER_SALT || "dev-salt"}`);
  const ipHash = await sha256Hex(`${ip}:${env.VOTER_SALT || "dev-salt"}`);

  try {
    await env.DB.prepare(
      "INSERT INTO votes (entry_id, voter_hash, ip_hash) VALUES (?, ?, ?)"
    )
      .bind(entryId, voterHash, ipHash)
      .run();
  } catch (err) {
    if (String(err).includes("UNIQUE")) {
      return json({ error: "already_voted" }, 409);
    }
    throw err;
  }

  const tally = await env.DB.prepare("SELECT COUNT(*) AS votes FROM votes WHERE entry_id = ?")
    .bind(entryId)
    .first();

  const res = json({ ok: true, entry_id: entryId, votes: tally.votes }, 201);
  if (setCookie) res.headers.append("Set-Cookie", setCookie);
  return res;
}

async function getResults(request, env) {
  if ((await getSetting(env, "results_public", "1")) !== "1") {
    return json({ error: "results_hidden" }, 403);
  }

  const { results } = await env.DB.prepare(
    `SELECT e.id, e.slug, e.name,
            (SELECT COUNT(*) FROM votes v WHERE v.entry_id = e.id) AS votes
       FROM entries e
      WHERE e.active = 1
      ORDER BY votes DESC, e.display_order ASC`
  ).all();

  const total = results.reduce((n, r) => n + r.votes, 0);
  return json({
    total_votes: total,
    results: results.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      votes: r.votes,
      share: total ? Math.round((r.votes / total) * 1000) / 10 : 0,
    })),
  });
}

/* ------------------------------------------------------------------ */
/* Admin API                                                           */
/* ------------------------------------------------------------------ */

function isAdmin(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return token.length > 0 && token === env.ADMIN_TOKEN;
}

async function adminCreateEntry(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const name = String(body?.name || "").trim();
  const slug = String(body?.slug || "").trim().toLowerCase();
  if (!name || !slug) return json({ error: "name_and_slug_required" }, 400);
  if (!/^[a-z0-9-]{1,64}$/.test(slug)) return json({ error: "invalid_slug" }, 400);

  try {
    const res = await env.DB.prepare(
      `INSERT INTO entries (slug, name, description, image_url, display_order)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(
        slug,
        name,
        String(body?.description || ""),
        body?.image_url ? String(body.image_url) : null,
        Number.isInteger(body?.display_order) ? body.display_order : 0
      )
      .run();
    return json({ ok: true, id: res.meta.last_row_id }, 201);
  } catch (err) {
    if (String(err).includes("UNIQUE")) return json({ error: "slug_taken" }, 409);
    throw err;
  }
}

async function adminUpdateEntry(request, env, id) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const fields = [];
  const values = [];
  for (const key of ["name", "description", "image_url", "display_order", "active"]) {
    if (key in (body || {})) {
      fields.push(`${key} = ?`);
      values.push(key === "active" ? (body[key] ? 1 : 0) : body[key]);
    }
  }
  if (!fields.length) return json({ error: "no_fields" }, 400);

  values.push(id);
  const res = await env.DB.prepare(`UPDATE entries SET ${fields.join(", ")} WHERE id = ?`)
    .bind(...values)
    .run();
  if (res.meta.changes === 0) return json({ error: "not_found" }, 404);
  return json({ ok: true });
}

async function adminUpdateSettings(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const allowed = ["voting_open", "results_public"];
  const updates = [];
  for (const key of allowed) {
    if (key in (body || {})) {
      updates.push(
        env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).bind(key, body[key] ? "1" : "0")
      );
    }
  }
  if (!updates.length) return json({ error: "no_fields" }, 400);

  await env.DB.batch(updates);
  return json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function getSetting(env, key, fallback) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : fallback;
}

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=") || null;
  }
  return null;
}

async function currentVoterHash(request, env) {
  const token = readCookie(request, VOTER_COOKIE);
  if (!token) return null;
  return sha256Hex(`${token}:${env.VOTER_SALT || "dev-salt"}`);
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function allowRequest(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || { start: now, count: 0 };
  if (now - bucket.start > RATE_LIMIT.windowMs) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  return bucket.count <= RATE_LIMIT.max;
}
