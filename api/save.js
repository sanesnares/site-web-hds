/**
 * Sauvegarde de progression 92 Rush — Supabase, table player_saves.
 * Camemberts, charges et achats suivent le PSEUDO (protégé par son code), plus seulement le téléphone.
 *
 * GET  ?deviceId=…                    → { ok, save, rev }   (save = null si rien d'enregistré)
 * POST { deviceId, data, baseRev }    → { ok, rev }  ou  { ok, conflict: true, save, rev }
 *
 * Identité = deviceId (comme le classement) : on ne lit / n'écrit que la sauvegarde du pseudo
 * que CET appareil possède. Sans code à 4 chiffres, pas de sauvegarde (le compte n'est pas récupérable).
 * owner_key = empreinte du code du compte : si un pseudo est libéré puis repris par quelqu'un d'autre,
 * l'ancienne sauvegarde n'est jamais héritée.
 * Ne touche jamais à players / scores (lecture seule sur players). Jamais d'IP stockée.
 * Si la table n'existe pas encore → { ok: false, noTable: true } (le jeu continue en local).
 */

const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const DEVICE_COOLDOWN_MS = 700;
const IP_WINDOW_MS = 60 * 1000;
const IP_MAX = 60;
const RATE_MAX_KEYS = 5000;
const deviceLast = new Map();
const ipHits = new Map();

const MAX_BANK = 999999;
const MAX_USES = 99;
const MAX_GAMES = 10000000;
const SKINS = new Set(["default", "teeFront", "teeBack"]);
const OWNED = ["shoes", "jetpack", "teeFront", "teeBack", "beanie"];

let tableOk = true;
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
  return id.length >= 8 ? id : "";
}

function clampInt(v, max) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, max);
}

/** Ne garde que les champs connus, bornés. null si ce n'est pas un objet. */
function cleanSave(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const o = d.owned && typeof d.owned === "object" ? d.owned : {};
  const owned = {};
  for (const k of OWNED) owned[k] = o[k] === true;
  const skin = SKINS.has(String(d.skin)) ? String(d.skin) : "default";
  return {
    gamesPlayed: clampInt(d.gamesPlayed, MAX_GAMES),
    bank: clampInt(d.bank, MAX_BANK),
    jetUses: clampInt(d.jetUses, MAX_USES),
    shoeUses: clampInt(d.shoeUses, MAX_USES),
    owned,
    skin: skin !== "default" && !owned[skin] ? "default" : skin,
    hat: d.hat === true && owned.beanie,
  };
}

function ownerKey(pinHash) {
  return crypto.createHash("sha256").update("save:" + String(pinHash)).digest("hex");
}

function isMissingTable(err) {
  return !!err && (String(err.code) === "PGRST205" || String(err.code) === "42P01");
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

function isThrottled(req, deviceId, isPost) {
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
  if (isPost && deviceId) {
    const last = deviceLast.get(deviceId) || 0;
    if (now - last < DEVICE_COOLDOWN_MS) throttled = true;
    else deviceLast.set(deviceId, now);
    prune(deviceLast);
  }
  return throttled;
}

/** Le compte (pseudo + code) que possède cet appareil, ou null. */
async function accountOf(sb, deviceId) {
  const { data, error } = await sb.from("players").select("device_id, name, pin_hash").eq("device_id", deviceId).maybeSingle();
  if (error) throw error;
  if (!data || !data.name) return null;
  return { nameKey: String(data.name).toLowerCase(), pinHash: data.pin_hash || "" };
}

async function readSave(sb, acct) {
  const { data, error } = await sb.from("player_saves").select("name_key, owner_key, rev, data").eq("name_key", acct.nameKey).maybeSingle();
  if (error) throw error;
  return data || null;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({ ok: false, error: "method" });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (_) { body = null; }
  }
  const isPost = req.method === "POST";
  const deviceId = cleanDeviceId(isPost ? body && body.deviceId : req.query && req.query.deviceId);
  if (!deviceId) {
    res.status(400).json({ ok: false, error: "device" });
    return;
  }
  if (!tableOk) {
    res.status(200).json({ ok: false, noTable: true });
    return;
  }
  if (isThrottled(req, deviceId, isPost)) {
    res.status(200).json({ ok: false, throttled: true });
    return;
  }

  try {
    const sb = getSupabase();
    if (!sb) {
      res.status(200).json({ ok: false, error: "env" });
      return;
    }
    const acct = await accountOf(sb, deviceId);
    if (!acct) {
      res.status(200).json({ ok: false, noAccount: true });
      return;
    }
    if (!acct.pinHash) {
      res.status(200).json({ ok: false, noPin: true });
      return;
    }
    const key = ownerKey(acct.pinHash);
    const row = await readSave(sb, acct);
    const mine = row && row.owner_key === key ? row : null;

    if (!isPost) {
      res.status(200).json({ ok: true, save: mine ? cleanSave(mine.data) : null, rev: mine ? mine.rev | 0 : 0 });
      return;
    }

    const data = cleanSave(body && body.data);
    if (!data) {
      res.status(400).json({ ok: false, error: "data" });
      return;
    }
    const baseRev = clampInt(body.baseRev, 2000000000);
    if (mine && (mine.rev | 0) !== baseRev) {
      // Une autre session du même compte a écrit entre-temps : le serveur fait foi.
      res.status(200).json({ ok: true, conflict: true, save: cleanSave(mine.data), rev: mine.rev | 0 });
      return;
    }
    const now = new Date().toISOString();
    if (row) {
      // Même compte : révision suivante. Ancien propriétaire du pseudo : on repart de zéro.
      const rev = mine ? baseRev + 1 : 1;
      const { error } = await sb.from("player_saves")
        .update({ owner_key: key, rev, data, updated_at: now })
        .eq("name_key", acct.nameKey);
      if (error) throw error;
      res.status(200).json({ ok: true, rev });
      return;
    }
    const { error } = await sb.from("player_saves").insert({ name_key: acct.nameKey, owner_key: key, rev: 1, data, updated_at: now });
    if (error) throw error;
    res.status(200).json({ ok: true, rev: 1 });
  } catch (err) {
    if (isMissingTable(err)) {
      tableOk = false;
      res.status(200).json({ ok: false, noTable: true });
      return;
    }
    console.error("[save]", err && err.message ? err.message : err);
    res.status(200).json({ ok: false, error: "server" });
  }
};

module.exports._test = { cleanSave, ownerKey };
