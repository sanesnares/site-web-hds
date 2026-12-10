/**
 * Classement partagé 92 Rush — Supabase.
 * Pseudo protégé par un code à 4 chiffres (haché, jamais renvoyé) : sert à récupérer son compte
 * sur un autre navigateur / téléphone.
 * GET  → ?deviceId=… → { scores (avec move = places gagnées/perdues en 30 min), me (avec rank), total, season }
 * POST → { scores, name?, deviceId? } → claim pseudo + upsert best score
 *
 * Un téléphone = un deviceId (localStorage). Jamais d’IP → pseudo.
 * Le deviceId est la seule preuve d’identité : il ne sort JAMAIS dans `scores`.
 * Accès DB uniquement via la clé secrète Supabase (serveur).
 */

const { createClient } = require("@supabase/supabase-js");
const crypto = require("crypto");

/* —— Code secret (4 chiffres) : récupérer son pseudo sur un autre navigateur / téléphone —— */
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
let pinColumns = true; // passe à false si la colonne pin_hash n’existe pas encore (migration non lancée)

function cleanPin(raw) {
  const p = String(raw == null ? "" : raw).replace(/\D/g, "");
  return p.length === 4 ? p : "";
}
function hashPin(pin) {
  const salt = crypto.randomBytes(12).toString("hex");
  const h = crypto.scryptSync(pin, salt, 32).toString("hex");
  return salt + ":" + h;
}
function checkPin(pin, stored) {
  if (!pin || !stored || stored.indexOf(":") < 0) return false;
  const [salt, h] = stored.split(":");
  const got = crypto.scryptSync(pin, salt, 32);
  const want = Buffer.from(h, "hex");
  return want.length === got.length && crypto.timingSafeEqual(got, want);
}
function isMissingColumn(err) {
  return !!err && (String(err.code) === "42703" || /pin_hash|pin_fails|pin_lock/i.test(err.message || ""));
}

const MAX = 40;
const SEASON = 5;

/* —— Bornes de plausibilité (doivent suivre index.html) —— */
const FINISH_METERS = 920;
const MAX_CAMS = 999;
const MAX_TIME_MS = 9 * 3600 * 1000;
// Vitesse max théorique : 340 px/s (shoes) × 1,15 (scooter) × 1,42 (stomp) / 18 px/m ≈ 31 m/s
const MAX_METERS_PER_SEC = 35;
const MIN_WIN_TIME_MS = Math.floor((FINISH_METERS / MAX_METERS_PER_SEC) * 1000); // ≈ 26 s

/* —— Anti-spam (best effort : mémoire par instance) —— */
const POST_COOLDOWN_MS = 1200;
const IP_WINDOW_MS = 60 * 1000;
const IP_MAX_POSTS = 30;
const RATE_MAX_KEYS = 5000;
const deviceLastPost = new Map();
const ipPosts = new Map();

/* —— Cache court du top (les écrans classement pollent) —— */
const TOP_TTL_MS = 2000;
let topCache = null;
let topCacheAt = 0;

const ALLOWED_ORIGINS = new Set([
  "https://92rush.vercel.app",
  "https://site-web-hds.vercel.app",
]);

const SCORE_COLS = "id, season, name, device_id, time_ms, meters, cams, win, at, rose_at";

function getSupabase() {
  const url = String(process.env.SUPABASE_URL || "").trim();
  // Dashboard récent : SUPABASE_SECRET_KEY ; ancien nom : SERVICE_ROLE
  const key = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY
      || process.env.SUPABASE_SECRET_KEY
      || ""
  ).trim();
  if (!url || !/^https:\/\//i.test(url) || !key) {
    const err = new Error("missing_supabase_env");
    err.code = "missing_supabase_env";
    throw err;
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function int(v) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : 0;
}

function rank(a, b) {
  if (!!a.win !== !!b.win) return a.win ? -1 : 1;
  if (a.win && b.win) return int(a.timeMs) - int(b.timeMs);
  if (int(a.meters) !== int(b.meters)) return int(b.meters) - int(a.meters);
  if (int(a.cams) !== int(b.cams)) return int(b.cams) - int(a.cams);
  return int(a.timeMs) - int(b.timeMs);
}

function cleanDeviceId(raw) {
  const id = String(raw || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return id.length >= 8 ? id : "";
}

/**
 * Pseudo : NFKC, sans caractères invisibles / de contrôle / bidi,
 * sans balises, 20 caractères max (points de code, pas de surrogate coupé).
 */
function cleanName(raw) {
  let s = String(raw == null ? "" : raw);
  try { s = s.normalize("NFKC"); } catch (_) {}
  s = s
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .replace(/[<>&"'`\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  s = Array.from(s).slice(0, 20).join("").trim();
  // Au moins un caractère visible (lettre, chiffre, symbole)
  if (!/[\p{L}\p{N}\p{S}\p{P}]/u.test(s)) return "";
  return s;
}

function cleanIncomingScore(e) {
  if (!e || typeof e !== "object") return null;
  if (int(e.season) !== SEASON) return null;
  const name = cleanName(e.name);
  if (!name) return null;
  const timeMs = int(e.timeMs);
  const meters = int(e.meters);
  const cams = int(e.cams);
  const win = !!e.win;
  if (timeMs <= 0 || timeMs > MAX_TIME_MS) return null;
  if (meters < 0 || meters > FINISH_METERS) return null;
  if (cams < 0 || cams > MAX_CAMS) return null;
  // Une victoire = arrivée atteinte, en un temps physiquement possible
  if (win && (meters < FINISH_METERS || timeMs < MIN_WIN_TIME_MS)) return null;
  // Distance impossible pour le temps écoulé (marge de 10 m)
  if (meters > (timeMs / 1000) * MAX_METERS_PER_SEC + 10) return null;
  // Date = heure serveur (on ne fait pas confiance à l’horloge du client)
  return { name, timeMs, meters, cams, win, at: Date.now(), season: SEASON };
}

function rowToScore(row) {
  if (!row) return null;
  const atMs = row.at ? new Date(row.at).getTime() : Date.now();
  const roseMs = row.rose_at ? new Date(row.rose_at).getTime() : 0;
  const out = {
    id: String(row.id != null ? row.id : row.name_key || row.name),
    name: row.name,
    timeMs: int(row.time_ms),
    meters: int(row.meters),
    cams: int(row.cams),
    win: !!row.win,
    at: atMs,
    season: int(row.season) || SEASON,
  };
  // Jamais de device_id dans la réponse : c'est la seule preuve d'identité.
  if (roseMs && Date.now() - roseMs < 90 * 1000) out.roseAt = roseMs;
  return out;
}

function isBetter(candidate, existing) {
  if (!existing) return true;
  return rank(candidate, existing) < 0;
}

/** Top trié en SQL (même ordre que rank) : victoires par temps, puis distance. */
async function fetchTopScores(sb, { fresh } = {}) {
  const now = Date.now();
  if (!fresh && topCache && now - topCacheAt < TOP_TTL_MS) return topCache;

  const [wins, runs] = await Promise.all([
    sb.from("scores").select(SCORE_COLS)
      .eq("season", SEASON).eq("win", true)
      .order("time_ms", { ascending: true })
      .limit(MAX),
    sb.from("scores").select(SCORE_COLS)
      .eq("season", SEASON).eq("win", false)
      .order("meters", { ascending: false })
      .order("cams", { ascending: false })
      .order("time_ms", { ascending: true })
      .limit(MAX),
  ]);
  if (wins.error) throw wins.error;
  if (runs.error) throw runs.error;

  const scores = [].concat(wins.data || [], runs.data || [])
    .map(rowToScore)
    .filter(Boolean)
    .sort(rank)
    .slice(0, MAX);
  topCache = scores;
  topCacheAt = Date.now();
  return scores;
}

/* —— Flèches de rang sur 30 min ——
 * Table board_snapshots (nouvelle, ne touche ni à players ni à scores) : une « photo » du top
 * { id de score → rang } à chaque fois que l’ordre change. Rang il y a 30 min = dernière photo
 * prise avant ce moment. move > 0 = places gagnées, < 0 = places perdues.
 * Si la table n’existe pas encore (SQL pas lancé), on renvoie le classement sans flèches. */
const MOVE_WINDOW_MS = 30 * 60 * 1000;
const SNAP_TTL_MS = 10 * 1000;
let snapTable = true;
let snapCache = null; // { fetchedAt, latest: {at, ranks}, base: {at, ranks} }

function isMissingTable(err) {
  return !!err && (String(err.code) === "42P01" || String(err.code) === "PGRST205" ||
    /board_snapshots/i.test(err.message || "") && /exist|find|schema cache/i.test(err.message || ""));
}

function ranksOf(scores) {
  const r = {};
  scores.forEach((s, i) => { r[String(s.id)] = i + 1; });
  return r;
}

// jsonb ne garde pas l’ordre des clés : on compare clé par clé
function sameRanks(a, b) {
  if (!a || !b) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Number(a[k]) === Number(b[k]));
}

async function loadSnaps(sb, now) {
  const cols = "at, ranks";
  const cutoff = new Date(now - MOVE_WINDOW_MS).toISOString();
  const [latest, base] = await Promise.all([
    sb.from("board_snapshots").select(cols).eq("season", SEASON).order("at", { ascending: false }).limit(1),
    sb.from("board_snapshots").select(cols).eq("season", SEASON).lte("at", cutoff).order("at", { ascending: false }).limit(1),
  ]);
  if (latest.error) throw latest.error;
  if (base.error) throw base.error;
  let baseRow = (base.data && base.data[0]) || null;
  if (!baseRow) {
    // Pas encore 30 min d’historique : on part de la plus vieille photo
    const oldest = await sb.from("board_snapshots").select(cols).eq("season", SEASON).order("at", { ascending: true }).limit(1);
    if (oldest.error) throw oldest.error;
    baseRow = (oldest.data && oldest.data[0]) || null;
  }
  return { latest: (latest.data && latest.data[0]) || null, base: baseRow };
}

/** Ajoute `move` aux scores du top (sans modifier le cache) et photographie le top s’il a changé. */
async function withMoves(sb, scores) {
  if (!snapTable || !Array.isArray(scores) || !scores.length) return scores;
  try {
    const now = Date.now();
    if (!snapCache || now - snapCache.fetchedAt > SNAP_TTL_MS) {
      snapCache = { fetchedAt: now, ...(await loadSnaps(sb, now)) };
    }
    const cur = ranksOf(scores);
    if (!snapCache.latest || !sameRanks(cur, snapCache.latest.ranks)) {
      const { error } = await sb.from("board_snapshots").insert({ season: SEASON, ranks: cur });
      if (error) throw error;
      const row = { at: new Date().toISOString(), ranks: cur };
      snapCache.latest = row;
      if (!snapCache.base) snapCache.base = row;
      // Les photos plus vieilles que la référence ne servent plus jamais (cette table uniquement)
      if (snapCache.base.at) {
        await sb.from("board_snapshots").delete().eq("season", SEASON).lt("at", snapCache.base.at);
      }
    }
    const base = snapCache.base && snapCache.base.ranks;
    if (!base) return scores;
    return scores.map((s, i) => {
      const prev = Number(base[String(s.id)]) || MAX + 1; // absent il y a 30 min = nouvel entrant
      const move = prev - (i + 1);
      return move ? { ...s, move } : s;
    });
  } catch (err) {
    if (isMissingTable(err)) snapTable = false;
    else console.error("[leaderboard] snapshots", err && err.message ? err.message : err);
    return scores;
  }
}

const PLAYER_COLS_PIN ="device_id, name, pin_hash, pin_fails, pin_lock_until";
async function selectPlayer(sb, col, val) {
  if (pinColumns) {
    const { data, error } = await sb.from("players").select(PLAYER_COLS_PIN).eq(col, val).maybeSingle();
    if (!error) return data || null;
    if (!isMissingColumn(error)) throw error;
    pinColumns = false;
  }
  const { data, error } = await sb.from("players").select("device_id, name").eq(col, val).maybeSingle();
  if (error) throw error;
  return data || null;
}
async function getPlayer(sb, deviceId) {
  return selectPlayer(sb, "device_id", deviceId);
}

async function getDeviceScoreRow(sb, deviceId) {
  const { data, error } = await sb
    .from("scores")
    .select(SCORE_COLS)
    .eq("season", SEASON)
    .eq("device_id", deviceId)
    .order("id", { ascending: true })
    .limit(1);
  if (error) throw error;
  return (data && data[0]) || null;
}

/* —— Total de joueurs classés (cache court, comme le top) —— */
let totalCache = null;
let totalCacheAt = 0;
async function countScores(sb, { fresh } = {}) {
  const now = Date.now();
  if (!fresh && totalCache != null && now - totalCacheAt < TOP_TTL_MS) return totalCache;
  const { count, error } = await sb.from("scores")
    .select("id", { count: "exact", head: true })
    .eq("season", SEASON);
  if (error) throw error;
  totalCache = count || 0;
  totalCacheAt = Date.now();
  return totalCache;
}

/** Rang exact d'un score (même ordre que rank) : 1 + nombre de scores strictement devant. */
async function rankOf(sb, e) {
  if (!e) return null;
  const base = () => sb.from("scores").select("id", { count: "exact", head: true }).eq("season", SEASON);
  let queries;
  if (e.win) {
    queries = [base().eq("win", true).lt("time_ms", e.timeMs)];
  } else {
    queries = [
      base().eq("win", true),
      base().eq("win", false).gt("meters", e.meters),
      base().eq("win", false).eq("meters", e.meters).gt("cams", e.cams),
      base().eq("win", false).eq("meters", e.meters).eq("cams", e.cams).lt("time_ms", e.timeMs),
    ];
  }
  const res = await Promise.all(queries);
  let ahead = 0;
  for (const r of res) {
    if (r.error) throw r.error;
    ahead += r.count || 0;
  }
  return ahead + 1;
}

async function resolveMe(sb, deviceId) {
  if (!deviceId) return null;
  const player = await getPlayer(sb, deviceId);
  if (!player || !player.name) return null;
  const scoreRow = await getDeviceScoreRow(sb, deviceId);
  const entry = rowToScore(scoreRow);
  let myRank = null;
  try { myRank = await rankOf(sb, entry); } catch (_) { myRank = null; }
  return {
    name: player.name,
    hasPin: pinColumns ? !!player.pin_hash : true,
    entry,
    rank: myRank,
    deviceId,
  };
}

function readDeviceId(req, body) {
  if (body && body.deviceId) return cleanDeviceId(body.deviceId);
  try {
    const h = req.headers && req.headers["x-device-id"];
    if (h) return cleanDeviceId(h);
    const q = req.query && req.query.deviceId;
    if (q) return cleanDeviceId(q);
  } catch (_) {}
  return "";
}

function isUniqueViolation(err) {
  return !!err && (String(err.code) === "23505" || /unique|duplicate/i.test(err.message || ""));
}

/**
 * Lie le pseudo à l’appareil.
 * - pseudo libre → il est à nous (avec le code s’il est fourni) ;
 * - pseudo à nous → on peut y ajouter un code s’il n’en a pas ;
 * - pseudo d’un autre appareil → il faut le bon code : le compte passe sur cet appareil ;
 * - vieux pseudo sans code et sans score cette saison → libéré.
 * Si l’appareil change de pseudo, sa ligne de score suit le nouveau nom.
 */
async function claimOrCheckName(sb, deviceId, claimName, pin) {
  const nameKey = claimName.toLowerCase();
  const owner = await selectPlayer(sb, "name_key", nameKey);

  if (owner && owner.device_id !== deviceId) {
    if (!pinColumns) return { nameTaken: true, canClaim: false };
    if (owner.pin_hash) {
      const lockUntil = owner.pin_lock_until ? new Date(owner.pin_lock_until).getTime() : 0;
      if (lockUntil > Date.now()) return { nameTaken: true, canClaim: false, needPin: true, locked: true };
      if (!pin) return { nameTaken: true, canClaim: false, needPin: true };
      if (!checkPin(pin, owner.pin_hash)) {
        const fails = (owner.pin_fails | 0) + 1;
        await sb.from("players").update({
          pin_fails: fails >= PIN_MAX_FAILS ? 0 : fails,
          pin_lock_until: fails >= PIN_MAX_FAILS ? new Date(Date.now() + PIN_LOCK_MS).toISOString() : null,
        }).eq("device_id", owner.device_id);
        return { nameTaken: true, canClaim: false, needPin: true, badPin: true, locked: fails >= PIN_MAX_FAILS };
      }
      await moveAccount(sb, owner.device_id, deviceId);
      topCache = null;
      return { nameTaken: false, canClaim: true, recovered: true };
    }
    // Ancien pseudo sans code : protégé s’il a joué cette saison, sinon libéré
    const oldRow = await getDeviceScoreRow(sb, owner.device_id);
    if (oldRow) return { nameTaken: true, canClaim: false };
    await releasePlayer(sb, owner.device_id);
  }

  const current = owner && owner.device_id === deviceId ? owner : await getPlayer(sb, deviceId);
  if (current && current.name === claimName) {
    if (pin && pinColumns && !current.pin_hash) {
      const { error } = await sb.from("players")
        .update({ pin_hash: hashPin(pin), pin_fails: 0, updated_at: new Date().toISOString() })
        .eq("device_id", deviceId);
      if (error) throw error;
      return { nameTaken: false, canClaim: true, pinSet: true };
    }
    return { nameTaken: false, canClaim: true };
  }

  const row = { device_id: deviceId, name: claimName, updated_at: new Date().toISOString() };
  // Nouveau pseudo : nouveau code (sinon on garde l’ancien code de l’appareil)
  if (pinColumns && pin) { row.pin_hash = hashPin(pin); row.pin_fails = 0; row.pin_lock_until = null; }
  const { error: upErr } = await sb.from("players").upsert(row, { onConflict: "device_id" });
  if (upErr) {
    // Course : un autre device a pris le name_key entre-temps
    if (isUniqueViolation(upErr)) return { nameTaken: true, canClaim: false };
    throw upErr;
  }

  // Le pseudo est à nous : une éventuelle vieille ligne de score sous ce nom
  // (orpheline ou d’un autre appareil) ne doit pas être héritée.
  const { error: delErr } = await sb
    .from("scores")
    .delete()
    .eq("season", SEASON)
    .eq("name_key", nameKey)
    .or("device_id.is.null,device_id.neq." + deviceId);
  if (delErr) throw delErr;

  // Renommage : le score de l’appareil suit le nouveau pseudo.
  const { error: renErr } = await sb
    .from("scores")
    .update({ name: claimName })
    .eq("season", SEASON)
    .eq("device_id", deviceId);
  if (renErr && !isUniqueViolation(renErr)) throw renErr;

  topCache = null;
  return { nameTaken: false, canClaim: true };
}

/** Supprime un joueur (ses vieilles lignes de score restent, détachées). */
async function releasePlayer(sb, deviceId) {
  const { error: e1 } = await sb.from("scores").update({ device_id: null }).eq("device_id", deviceId);
  if (e1) throw e1;
  const { error: e2 } = await sb.from("players").delete().eq("device_id", deviceId);
  if (e2) throw e2;
}

/** Bon code : le compte (pseudo + score de la saison) passe de l’ancien appareil au nouveau. */
async function moveAccount(sb, fromDevice, toDevice) {
  // L’ancienne identité du nouvel appareil disparaît (son score de saison avec)
  const { error: e0 } = await sb.from("scores").delete().eq("season", SEASON).eq("device_id", toDevice);
  if (e0) throw e0;
  await releasePlayer(sb, toDevice);
  // Détache les scores de l’ancien appareil, déplace le joueur, rattache
  const { data: rows, error: e1 } = await sb.from("scores").select("id").eq("device_id", fromDevice);
  if (e1) throw e1;
  const { error: e2 } = await sb.from("scores").update({ device_id: null }).eq("device_id", fromDevice);
  if (e2) throw e2;
  const { error: e3 } = await sb.from("players")
    .update({ device_id: toDevice, pin_fails: 0, pin_lock_until: null, updated_at: new Date().toISOString() })
    .eq("device_id", fromDevice);
  if (e3) throw e3;
  for (const r of rows || []) {
    const { error } = await sb.from("scores").update({ device_id: toDevice }).eq("id", r.id);
    if (error) throw error;
  }
}

/** Garde le meilleur score de l’appareil. Écriture conditionnelle (pas d’écrasement en course). */
async function upsertBestScore(sb, deviceId, entry) {
  const prevRow = await getDeviceScoreRow(sb, deviceId);
  const prev = rowToScore(prevRow);
  if (prev && !isBetter(entry, prev)) return false;

  const payload = {
    season: SEASON,
    name: entry.name,
    device_id: deviceId,
    time_ms: entry.timeMs,
    meters: entry.meters,
    cams: entry.cams,
    win: entry.win,
    at: new Date().toISOString(),
    rose_at: prevRow ? new Date().toISOString() : null,
  };

  if (prevRow) {
    // Verrou optimiste : n’écrit que si la ligne n’a pas bougé depuis la lecture
    const { data, error } = await sb
      .from("scores")
      .update(payload)
      .eq("id", prevRow.id)
      .eq("time_ms", prevRow.time_ms)
      .eq("meters", prevRow.meters)
      .eq("cams", prevRow.cams)
      .eq("win", prevRow.win)
      .select("id");
    if (error) throw error;
    if (!data || !data.length) return false;
  } else {
    const { error } = await sb.from("scores").insert(payload);
    if (error) {
      // Course (double envoi) ou nom déjà en base : le prochain envoi réconciliera
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
  topCache = null;
  return true;
}

function pickBestIncoming(incoming, name) {
  let best = null;
  const key = name.toLowerCase();
  const list = Array.isArray(incoming) ? incoming.slice(0, 60) : [];
  for (const raw of list) {
    const e = cleanIncomingScore(raw);
    if (!e) continue;
    if (e.name.toLowerCase() !== key) continue;
    if (!best || isBetter(e, best)) best = e;
  }
  if (best) best.name = name;
  return best;
}

function clientIp(req) {
  try {
    const xf = String((req.headers && req.headers["x-forwarded-for"]) || "");
    const ip = xf.split(",")[0].trim();
    return ip || (req.socket && req.socket.remoteAddress) || "";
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

/** true = requête à freiner */
function isThrottled(req, deviceId) {
  const now = Date.now();
  let throttled = false;

  const ip = clientIp(req);
  if (ip) {
    let slot = ipPosts.get(ip);
    if (!slot || now - slot.start > IP_WINDOW_MS) slot = { start: now, n: 0 };
    slot.n += 1;
    ipPosts.set(ip, slot);
    if (slot.n > IP_MAX_POSTS) throttled = true;
    prune(ipPosts);
  }

  if (deviceId) {
    const last = deviceLastPost.get(deviceId) || 0;
    if (now - last < POST_COOLDOWN_MS) throttled = true;
    else deviceLastPost.set(deviceId, now);
    prune(deviceLastPost);
  }
  return throttled;
}

function setCors(req, res) {
  const origin = String((req.headers && req.headers.origin) || "");
  if (ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Device-Id");
}

module.exports = async function handler(req, res) {
  setCors(req, res);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  try {
    const sb = getSupabase();

    if (req.method === "GET") {
      const deviceId = readDeviceId(req, null);
      const [scores, me, total] = await Promise.all([
        fetchTopScores(sb),
        resolveMe(sb, deviceId),
        countScores(sb).catch(() => null),
      ]);
      res.status(200).json({ scores: await withMoves(sb, scores), me, total, season: SEASON });
      return;
    }

    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") {
        try {
          body = JSON.parse(body);
        } catch (_) {
          body = {};
        }
      }
      if (!body || typeof body !== "object") body = {};
      const deviceId = readDeviceId(req, body);

      if (isThrottled(req, deviceId)) {
        // Aucune écriture : on renvoie juste le top (souvent depuis le cache)
        const scores = await withMoves(sb, await fetchTopScores(sb));
        res.status(200).json({ scores, me: null, season: SEASON, throttled: true });
        return;
      }

      const claimName = cleanName(body.name);
      const pin = cleanPin(body.pin);
      let nameTaken = false;
      let claimInfo = {};

      if (deviceId) {
        let myName = "";
        if (claimName) {
          const claim = await claimOrCheckName(sb, deviceId, claimName, pin);
          nameTaken = !!claim.nameTaken;
          claimInfo = {
            needPin: !!claim.needPin, badPin: !!claim.badPin, locked: !!claim.locked,
            recovered: !!claim.recovered, pinSet: !!claim.pinSet,
          };
          if (claim.canClaim) myName = claimName;
        } else {
          // Score sans renommer : pseudo déjà lié à l’appareil
          const player = await getPlayer(sb, deviceId);
          if (player && player.name) myName = player.name;
        }
        if (myName) {
          const best = pickBestIncoming(body.scores, myName);
          if (best) await upsertBestScore(sb, deviceId, best);
        }
      }

      const [scores, me, total] = await Promise.all([
        fetchTopScores(sb, { fresh: true }),
        resolveMe(sb, deviceId),
        countScores(sb, { fresh: true }).catch(() => null),
      ]);
      res.status(200).json({ scores: await withMoves(sb, scores), me, total, nameTaken, ...claimInfo, season: SEASON });
      return;
    }

    res.status(405).json({ error: "method" });
  } catch (err) {
    const code = err && err.code;
    if (code === "missing_supabase_env") {
      res.status(503).json({
        error: "supabase_not_configured",
        scores: [],
        me: null,
        season: SEASON,
      });
      return;
    }
    console.error("[leaderboard]", err && err.message ? err.message : err);
    res.status(500).json({
      error: "server",
      scores: [],
      me: null,
      season: SEASON,
    });
  }
};

// Exposé pour les tests locaux uniquement
module.exports._test = { cleanName, cleanIncomingScore, rank, pickBestIncoming };
