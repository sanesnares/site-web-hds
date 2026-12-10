/**
 * Compteur de clics sortants 92 Rush (Listenify) — Supabase, table link_clicks.
 * POST { deviceId, place, target } → 204. Rien n'est renvoyé, rien n'est lu.
 *
 * Écriture seule (pas de GET public) : les stats se lisent dans Supabase → SQL Editor.
 * Jamais d'IP stockée : l'IP ne sert qu'au frein anti-spam en mémoire.
 * Si la table n'existe pas encore, on ignore sans erreur (le jeu n'est jamais gêné).
 */

const { createClient } = require("@supabase/supabase-js");

const PLACES = new Set(["accueil", "pause", "fin", "radio", "hub", "classement", "autre"]);

const DEVICE_COOLDOWN_MS = 800;
const IP_WINDOW_MS = 60 * 1000;
const IP_MAX = 40;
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

/** Garde uniquement le chemin d'un lien listenify.app (ex. "/ysemo/faux-frere"). */
function cleanTarget(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:" || !/(^|\.)listenify\.app$/i.test(u.hostname)) return null;
    const path = (u.hostname.replace(/^www\./i, "") + u.pathname + (u.hash || "")).replace(/[^a-zA-Z0-9/#._-]/g, "");
    return path.slice(0, 80) || null;
  } catch (_) {
    return null;
  }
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
    if (now - last < DEVICE_COOLDOWN_MS) throttled = true; // double-clic / double envoi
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

  const target = cleanTarget(body.target);
  if (!target) {
    res.status(400).json({ error: "target" });
    return;
  }
  const place = PLACES.has(String(body.place)) ? String(body.place) : "autre";
  const deviceId = cleanDeviceId(body.deviceId);

  if (isThrottled(req, deviceId)) {
    res.status(204).end();
    return;
  }

  try {
    const sb = getSupabase();
    if (sb) {
      const { error } = await sb.from("link_clicks").insert({ device_id: deviceId, place, target });
      if (error) console.error("[click]", error.message || error);
    }
  } catch (err) {
    console.error("[click]", err && err.message ? err.message : err);
  }
  res.status(204).end();
};

module.exports._test = { cleanTarget, cleanDeviceId };
