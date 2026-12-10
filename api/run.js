/**
 * Journal des parties 92 Rush — Supabase, table runs (une ligne par fin de partie).
 * POST { deviceId, reason, meters, cams, timeMs, newRecord, jet, shoe, platform, deathN } → 204.
 *
 * Écriture seule (pas de GET public) : les stats se lisent dans Supabase → SQL Editor.
 * Ne touche jamais au classement (scores / players). Jamais d'IP stockée.
 * Si la table n'existe pas encore, on ignore sans erreur (le jeu n'est jamais gêné).
 */

const { createClient } = require("@supabase/supabase-js");

const SEASON = 5;
const REASONS = new Set(["win", "seine", "chems", "rocket", "spike", "police", "angry", "boss"]);
const PLATFORMS = new Set(["mobile", "desktop"]);

const DEVICE_COOLDOWN_MS = 1500;
const IP_WINDOW_MS = 60 * 1000;
const IP_MAX = 30;
const RATE_MAX_KEYS = 5000;
const deviceLast = new Map();
const ipHits = new Map();

let sbClient = null;
function getSupabase() {
  if (sbClient) return sbClient;
  const url = String(process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "").trim();
  if (!url || !/^https:\/\//i.test(url) || !key) return null;
  sbClient = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return sbClient;
}

function cleanDeviceId(raw) {
  const id = String(raw || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return id.length >= 8 ? id : null;
}

/** Entier borné, ou null si hors bornes / pas un nombre. */
function intIn(v, min, max) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function cleanRun(body) {
  const reason = String(body.reason || "");
  if (!REASONS.has(reason)) return null;
  const meters = intIn(body.meters, 0, 5000);
  const cams = intIn(body.cams, 0, 999);
  const timeMs = intIn(body.timeMs, 0, 9 * 3600 * 1000);
  if (meters == null || cams == null || timeMs == null) return null;
  return {
    reason,
    win: reason === "win",
    meters,
    cams,
    time_ms: timeMs,
    new_record: body.newRecord === true,
    jet: body.jet === true,
    shoe: body.shoe === true,
    platform: PLATFORMS.has(String(body.platform)) ? String(body.platform) : null,
    death_n: intIn(body.deathN, 0, 1000000),
  };
}

function clientIp(req) {
  try {
    const xf = String((req.headers && req.headers["x-forwarded-for"]) || "");
    return xf.split(",")[0].trim() || (req.socket && req.socket.remoteAddress) || "";
  } catch (_) {
    return "";
  }
}

function prune(map) {
  if (map.size <= RATE_MAX_KEYS) return;
  let n = map.size - RATE_MAX_KEYS + 500;
  for (const k of map.keys()) {
    map.delete(k);
    if (--n <= 0) break;
  }
}

function isThrottled(req, deviceId) {
  const now = Date.now();
  let throttled = false;
  const ip = clientIp(req);
  if (ip) {
    let slot = ipHits.get(ip);
    if (!slot || now - slot.start > IP_WINDOW_MS) slot = { start: now, n: 0 };
    slot.n += 1;
    ipHits.set(ip, slot);
    if (slot.n > IP_MAX) throttled = true;
    prune(ipHits);
  }
  if (deviceId) {
    const last = deviceLast.get(deviceId) || 0;
    if (now - last < DEVICE_COOLDOWN_MS) throttled = true;
    else deviceLast.set(deviceId, now);
    prune(deviceLast);
  }
  return throttled;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") {
    res.status(405).json({ error: "method" });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (_) { body = null; }
  }
  if (!body || typeof body !== "object") {
    res.status(400).json({ error: "body" });
    return;
  }

  const run = cleanRun(body);
  if (!run) {
    res.status(400).json({ error: "run" });
    return;
  }
  const deviceId = cleanDeviceId(body.deviceId);

  if (isThrottled(req, deviceId)) {
    res.status(204).end();
    return;
  }

  try {
    const sb = getSupabase();
    if (sb) {
      const { error } = await sb.from("runs").insert({ device_id: deviceId, season: SEASON, ...run });
      if (error) console.error("[run]", error.message || error);
    }
  } catch (err) {
    console.error("[run]", err && err.message ? err.message : err);
  }
  res.status(204).end();
};

module.exports._test = { cleanRun };
