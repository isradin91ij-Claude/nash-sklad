"use strict";
/*
 * Онлайн Склад — серверная программа.
 * Чистый Node.js, без внешних зависимостей (крутится на 1 ГБ RAM).
 * Хранит данные каждого предпринимателя отдельно, фото — файлами на сервере.
 * Пароли хранятся только в виде криптографического хэша (scrypt), не в открытом виде.
 */
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "3000", 10);
const DATA = process.env.DATA || path.join(__dirname, "data");
const APP = process.env.APP || path.join(__dirname, "app");

/* --- Версия приложения (читается из index.html при старте) --- */
let APP_VERSION = "0";
try {
  const idx = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  const m = idx.match(/APP_VERSION\s*=\s*"([^"]+)"/);
  if (m) APP_VERSION = m[1];
} catch (e) { /* файл появится после первого деплоя */ }
const BIZ = path.join(DATA, "biz");
const ACCOUNTS_FILE = path.join(DATA, "accounts.json");
const TOKENS_FILE = path.join(DATA, "tokens.json");
const INVITES_FILE = path.join(DATA, "invites.json");
const WHOLESALERS_FILE = path.join(DATA, "wholesalers.json");
const CONFIG_FILE = path.join(DATA, "config.json");

const MAX_JSON = 9 * 1024 * 1024;   // состояние склада (пока с фото внутри)
const MAX_PHOTO = 5 * 1024 * 1024;  // одно фото
const RENEW_DAYS = 30; // на сколько дней продлевает один код приглашения
const TRIAL_DAYS = 15; // длительность демо/пробного режима, дней
const TOKEN_TTL = 120 * 24 * 3600 * 1000; // 120 дней
const PROMO_TOTAL = 100; // акция: первые N магазинов

for (const d of [DATA, BIZ, APP]) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} }

/* ---------- маленькое хранилище в JSON (атомарная запись) ---------- */
function readJSON(file, def) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return def; }
}
function writeJSON(file, obj) {
  const tmp = file + ".tmp" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

let accounts = readJSON(ACCOUNTS_FILE, { nextId: 1, byLogin: {} });
let tokens = readJSON(TOKENS_FILE, {});
let invites = readJSON(INVITES_FILE, { codes: [] });
let wholesalers = readJSON(WHOLESALERS_FILE, { nextId: 1, list: [] });
function saveAccounts() { writeJSON(ACCOUNTS_FILE, accounts); }
function saveTokens() { writeJSON(TOKENS_FILE, tokens); }
function saveInvites() { writeJSON(INVITES_FILE, invites); }
function saveWholesalers() { writeJSON(WHOLESALERS_FILE, wholesalers); }
function getConfig() { return readJSON(CONFIG_FILE, {}); }
function saveConfig(c) { writeJSON(CONFIG_FILE, c); }

/* ---------- Telegram-уведомления ---------- */
const TG_FILE = path.join(DATA, "telegram.json");
let tgConf = readJSON(TG_FILE, { botToken: "", chatId: "" });
function saveTg() { writeJSON(TG_FILE, tgConf); }
/* текст от пользователей нельзя вставлять в HTML-сообщение как есть: символы < > & ломают отправку */
const tgEsc = v => String(v == null ? "" : v).slice(0, 120).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/* Возвращает Promise {ok, error}: он никогда не отклоняется, поэтому обычные уведомления можно слать «и забыть»,
   а кнопка «Тест» в приложении показывает настоящий ответ Telegram */
const TG_TIMEOUT = +process.env.TG_TIMEOUT || 10000;
function tgSend(text) {
  return new Promise(resolve => {
    if (!tgConf.botToken || !tgConf.chatId) return resolve({ ok: false, error: "not_configured" });
    const data = JSON.stringify({ chat_id: tgConf.chatId, text, parse_mode: "HTML" });
    let done = false;
    const fin = r => { if (!done) { done = true; resolve(r); } };
    const req = https.request({
      hostname: "api.telegram.org",
      path: `/bot${tgConf.botToken}/sendMessage`,
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      timeout: TG_TIMEOUT
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        let j = {}; try { j = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) {}
        if (res.statusCode === 200 && j.ok) return fin({ ok: true });
        const desc = String(j.description || ("http " + res.statusCode)).slice(0, 160);
        console.error("telegram:", res.statusCode, desc);   // токен в журнал не пишем
        fin({ ok: false, error: desc });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", e => { console.error("telegram:", e.message); fin({ ok: false, error: e.message === "timeout" ? "timeout" : "network" }); });
    req.end(data);
  });
}

/* ---------- ограничения пробного режима ---------- */
const TRIAL_IP_PER_HOUR = 10;                                   // с одного адреса (в Бишкеке многие сидят за одним мобильным адресом — поэтому не мало)
const TRIAL_DAY_CAP = +process.env.TRIAL_DAY_CAP || 200;        // всего за сутки
const TRIAL_PHONE_DAYS = 30;                                    // один пробный режим на номер телефона
const trialHits = new Map();                                    // ip -> [время, ...]
const phoneKey = v => { const d = String(v || "").replace(/\D/g, ""); return d.length >= 7 ? d.slice(-9) : ""; }; // последние 9 цифр: +996 700 123 456 == 0700123456
function trialCheck(ip, phone) {
  const now = Date.now(), pk = phoneKey(phone), digits = String(phone).replace(/\D/g, "");
  if (!pk || digits.length > 15 || !/^\+?[\d\s()\-]+$/.test(phone)) return { code: 400, error: "bad_phone" };
  const hits = (trialHits.get(ip) || []).filter(t => now - t < 3600000);
  if (hits.length >= TRIAL_IP_PER_HOUR) return { code: 429, error: "wait" };
  let today = 0;
  for (const a of Object.values(accounts.byLogin)) {
    if (a.inviteUsed === "TRIAL" && now - (a.created || 0) < 86400000) today++;
    if (now - (a.created || 0) < TRIAL_PHONE_DAYS * 86400000 && (phoneKey(a.phone) === pk || phoneKey(a.profile && a.profile.phone) === pk)) return { code: 409, error: "phone_used" };
  }
  if (today >= TRIAL_DAY_CAP) return { code: 429, error: "busy" };
  trialHits.set(ip, hits.concat(now));
  return null;
}

/* ---------- статистика посещений: по дням (Бишкек), 30 дней, без хранения IP ---------- */
const STATS_FILE = path.join(DATA, "stats.json");
let stats = readJSON(STATS_FILE, { salt: crypto.randomBytes(16).toString("hex"), days: {} });
let statsTimer = null;
const dayKey = ago => new Date(Date.now() + 6 * 3600000 - ago * 86400000).toISOString().slice(0, 10);
function markVisit(kind, id) {
  const key = crypto.createHash("sha256").update(stats.salt + "|" + id).digest("hex").slice(0, 16);
  const day = stats.days[dayKey(0)] || (stats.days[dayKey(0)] = { app: {}, cat: {} });
  if (day[kind][key]) return;
  day[kind][key] = 1;
  for (const d of Object.keys(stats.days)) if (d < dayKey(29)) delete stats.days[d];
  if (!statsTimer) statsTimer = setTimeout(() => {
    statsTimer = null;
    try { writeJSON(STATS_FILE, stats); } catch (e) { console.error("stats:", e.message); }
  }, 5000);
}
function statsSummary() {
  const count = kind => {
    const today = Object.keys((stats.days[dayKey(0)] || {})[kind] || {}).length;
    const all = new Set();
    for (const [d, v] of Object.entries(stats.days)) if (d >= dayKey(29)) for (const k in v[kind]) all.add(k);
    return { today, month: all.size };
  };
  const now = Date.now(), week = 7 * 86400000;
  const list = Object.values(accounts.byLogin).filter(x => x.id !== 1);
  const until = x => x.paidUntil || 0;
  return {
    app: Object.assign({ registered: list.length, new7d: list.filter(x => now - (x.created || 0) < week).length }, count("app")),
    catalog: Object.assign(count("cat"), {
      wholesalers: wholesalers.list.filter(w => Object.values(w.shops).includes("ok")).length,
      pending: wholesalers.list.filter(w => Object.values(w.shops).some(s => s === "pending" || s === "pending_paid")).length
    }),
    subs: {
      demo: list.filter(x => x.trial && until(x) > now).length,
      ending7d: list.filter(x => until(x) > now && until(x) - now <= week).length,
      expired: list.filter(x => until(x) > 0 && until(x) <= now).length
    }
  };
}
function genInviteCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) code += chars[bytes[i] % chars.length];
  return code.slice(0, 3) + "-" + code.slice(3);
}

/* ---------- авто-коды регистрации ----------
   Отдельно от invites: ими нельзя продлить оплату, только зарегистрироваться на TRIAL_DAYS дней */
const SIGNUP_FILE = path.join(DATA, "signup.json");
let signup = readJSON(SIGNUP_FILE, {});
const signupHits = new Map();
function newSignupCode(ip) {
  const now = Date.now();
  const hits = (signupHits.get(ip) || []).filter(t => now - t < 3600000);
  for (const c in signup) if (now - signup[c] > 86400000) delete signup[c];
  if (hits.length >= 5 || Object.keys(signup).length >= 500) return null;
  signupHits.set(ip, hits.concat(now));
  const code = genInviteCode();
  signup[code] = now; writeJSON(SIGNUP_FILE, signup);
  return code;
}
const signupValid = c => !!signup[c] && Date.now() - signup[c] <= 86400000;

/* ---------- анкета предпринимателя ---------- */
const PROFILE_KEYS = ["firstName", "lastName", "shopName", "brand", "phone", "wa", "city", "market", "row", "spot"];
function cleanProfile(src) {
  const out = {};
  for (const k of PROFILE_KEYS) out[k] = String((src || {})[k] || "").trim().slice(0, 80);
  return out;
}
const profileComplete = p => !!(p && p.firstName && p.lastName && p.shopName && p.phone);
/* анкета + то, что уже есть у старых аккаунтов (данные магазина, email, телефон демо) */
function fullProfile(acc, st) {
  const biz = (st && st.biz) || {}, pr = acc.profile || {};
  const fallback = { shopName: acc.trial && String(acc.login).startsWith("trial_") ? "" : biz.name, phone: biz.phone || acc.phone, wa: biz.wa, city: biz.city, market: biz.market, row: biz.row, spot: biz.spot };
  const out = {};
  for (const k of PROFILE_KEYS) out[k] = pr[k] || fallback[k] || "";
  out.email = acc.email || "";
  return out;
}

/* ---------- каталоги ---------- */
/* тариф «с каталогом»: у старых аккаунтов (кроме пробных) каталог есть */
function hasCatalog(acc) { return !!acc && (acc.id === 1 || (acc.catalog === undefined ? !acc.trial : !!acc.catalog)); }
function catalogLive(acc) { return hasCatalog(acc) && !acc.blocked && !(acc.paidUntil > 0 && Date.now() > acc.paidUntil); }
/* оптовик: shops {idМагазина: "ok" | "pending" (решает магазин) | "pending_paid" (платный доступ, решает админ)} */
(function migrateWholesalers() {
  let ch = false;
  for (const w of wholesalers.list) if (!w.shops) { w.shops = { 1: w.approved ? "ok" : "pending" }; delete w.approved; ch = true; }
  if (ch) saveWholesalers();
})();
const wsByToken = t => t ? wholesalers.list.find(w => w.token === t) : null;
/* новый код: с каталогом или без; список «без каталога» хранится отдельно */
function useInvite(inv) {
  const idx = invites.codes.indexOf(inv);
  if (idx === -1) return null;
  const no = invites.noCat || [], catalog = !no.includes(inv);
  invites.codes.splice(idx, 1); invites.noCat = no.filter(c => c !== inv); saveInvites();
  return { catalog };
}

/* почистить старые токены при старте */
(function cleanTokens() {
  const now = Date.now(); let ch = false;
  for (const t in tokens) { if (!tokens[t] || now - tokens[t].ts > TOKEN_TTL) { delete tokens[t]; ch = true; } }
  if (ch) saveTokens();
})();

/* ---------- пароли ---------- */
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 32).toString("hex"); }
function makeSalt() { return crypto.randomBytes(16).toString("hex"); }
function safeEq(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function newToken() { return crypto.randomBytes(24).toString("hex"); }
function normLogin(s) { return String(s || "").trim().toLowerCase(); }

/* ---------- анти-подбор пароля ---------- */
const rate = new Map(); // ip -> {n, until}
function rateBlocked(ip) { const r = rate.get(ip); return r && r.until > Date.now(); }
function rateFail(ip) {
  const r = rate.get(ip) || { n: 0, until: 0 };
  r.n++; if (r.n >= 6) { r.until = Date.now() + 60000; r.n = 0; }
  rate.set(ip, r);
}
function rateOk(ip) { rate.delete(ip); }

/* ---------- каталог бизнеса ---------- */
function bizDir(id) { return path.join(BIZ, String(id)); }
function statePath(id) { return path.join(bizDir(id), "state.json"); }
/* ---------- индекс продавцов/кладовщиков (логин -> склад) ---------- */
const sellerIndex = new Map(); // login -> Set(bizId)
function sha256(s) { return crypto.createHash("sha256").update(String(s), "utf8").digest("hex"); }
function indexBiz(id, st) {
  for (const [lg, set] of sellerIndex) { set.delete(id); if (!set.size) sellerIndex.delete(lg); }
  const list = (st && Array.isArray(st.sellers)) ? st.sellers : [];
  for (const x of list) {
    const lg = normLogin(x && x.login); if (!lg) continue;
    if (!sellerIndex.has(lg)) sellerIndex.set(lg, new Set());
    sellerIndex.get(lg).add(id);
  }
}
(function buildIndex() {
  let dirs = []; try { dirs = fs.readdirSync(BIZ); } catch (e) {}
  for (const d of dirs) { if (/^\d+$/.test(d)) indexBiz(+d, readJSON(statePath(+d), null)); }
})();
function clientHashOk(rec, login, pw) {
  /* тот же хэш, что считает приложение: SHA-256(соль:логин:пароль) */
  if (!rec || rec.kind !== "s" || !rec.salt || !rec.hash) return false;
  return safeEq(rec.hash, sha256(rec.salt + ":" + normLogin(login) + ":" + pw));
}
function accById(id) { return Object.values(accounts.byLogin).find(x => x.id === id) || null; }

/* ---------- SSE: живая синхронизация ---------- */
const sseClients = new Map(); // bizId -> Set({res, tok})
function sseAdd(bizId, res, tok) {
  if (!sseClients.has(bizId)) sseClients.set(bizId, new Set());
  const c = { res, tok };
  sseClients.get(bizId).add(c);
  res.on("close", () => { const s = sseClients.get(bizId); if (s) { s.delete(c); if (!s.size) sseClients.delete(bizId); } });
}
function sseNotify(bizId, excludeTok) {
  const s = sseClients.get(bizId); if (!s) return;
  const msg = `data: sync\n\n`;
  for (const c of s) { if (c.tok !== excludeTok) try { c.res.write(msg); } catch (e) {} }
}
function issueToken(id, role, login) {
  const tok = newToken(); tokens[tok] = { id, role, login, ts: Date.now() }; saveTokens(); return tok;
}
/* для продавца/кладовщика скрываем хэши паролей */
function sanitize(st) {
  if (!st) return st;
  const c = Object.assign({}, st);
  if (c.auth) c.auth = { login: c.auth.login || "" };
  if (Array.isArray(c.sellers)) c.sellers = c.sellers.map(x => ({ login: x.login, r: x.r }));
  return c;
}
/* сжатая копия фото: <имя>-s.jpg рядом с оригиналом. Принимаем только маленький JPEG; уже готовую не перезаписываем */
const MAX_THUMB = 250 * 1024;
function saveThumb(id, base, data) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(data || ""));
  if (!m || !/^[a-f0-9]+$/i.test(base)) return "";
  const buf = Buffer.from(m[1], "base64");
  if (!buf.length || buf.length > MAX_THUMB) return "";
  const file = path.join(photoDir(id), base + "-s.jpg");
  try { if (!fs.existsSync(file)) fs.writeFileSync(file, buf); } catch (e) { return ""; }
  return "/photos/" + id + "/" + base + "-s.jpg";
}
function photoDir(id) { const d = path.join(bizDir(id), "photos"); try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} return d; }

/* ---------- http helpers ---------- */
function send(res, code, obj, headers) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Token",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  }, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) { reject(new Error("too_big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function clientIp(req) {
  return (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
}
function auth(req) {
  const h = req.headers["authorization"] || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : (req.headers["x-token"] || "");
  const rec = tokens[tok];
  if (!rec) return null;
  if (Date.now() - rec.ts > TOKEN_TTL) { delete tokens[tok]; saveTokens(); return null; }
  const role = rec.role || "owner";
  if (role !== "owner") {
    const set = sellerIndex.get(normLogin(rec.login));
    if (!set || !set.has(rec.id)) { delete tokens[tok]; saveTokens(); return null; }
  }
  return { token: tok, id: rec.id, role, login: rec.login || "" };
}

/* ---------- статика (сама программа-приложение) ---------- */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime" };
function serveFile(res, file, fallbackHtml, req) {
  fs.readFile(file, (err, buf) => {
    if (err) {
      if (fallbackHtml) return serveFile(res, path.join(APP, "index.html"), false, req);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Not found"); return;
    }
    const ext = path.extname(file).toLowerCase();
    const isSW = file.endsWith("sw.js");
    const cc = isSW ? "no-cache, no-store, must-revalidate" : (ext === ".html" || ext === ".js" || ext === ".webmanifest") ? "no-cache, must-revalidate" : "public, max-age=86400";
    const ctype = MIME[ext] || "application/octet-stream";
    const m = req && req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (m && (ext === ".mp4" || ext === ".webm" || ext === ".mov")) { /* Range — нужен iPhone/Safari для видео */
      let a = m[1] === "" ? Math.max(0, buf.length - Number(m[2])) : Number(m[1]);
      let b = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
      if (a > b || a >= buf.length) { res.writeHead(416, { "Content-Range": "bytes */" + buf.length }); return res.end(); }
      res.writeHead(206, { "Content-Type": ctype, "Content-Length": b - a + 1, "Content-Range": "bytes " + a + "-" + b + "/" + buf.length, "Accept-Ranges": "bytes", "Cache-Control": cc });
      return res.end(buf.subarray(a, b + 1));
    }
    res.writeHead(200, { "Content-Type": ctype, "Content-Length": buf.length, "Accept-Ranges": "bytes", "Cache-Control": cc });
    res.end(buf);
  });
}
function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  if (p !== base && !p.startsWith(base + path.sep)) return null;
  return p;
}

/* ---------- страница по QR ---------- */
const escH = s => String(s || "").replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
function intlPhone(v) {
  let n = String(v || "").replace(/\D/g, "");
  if (n.length === 10 && n[0] === "0") n = "996" + n.slice(1);
  else if (n.length === 9) n = "996" + n;
  return n.length >= 9 ? n : "";
}
function contactLinks(biz) {
  const b = biz || {}, wa = intlPhone(b.wa || b.phone);
  const s = String(b.tg || "").trim().replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, "").replace(/^@/, "");
  let tg = "";
  if (/^\+?[\d\s()-]{9,}$/.test(s)) tg = "https://t.me/+" + intlPhone(s);
  else if (/^\+?[A-Za-z0-9_-]{4,}$/.test(s)) tg = "https://t.me/" + s;
  const w = String(b.wa || "").trim();
  const link = /^(https?:\/\/)?((www\.|api\.|chat\.)?whatsapp\.com|wa\.me)\/\S+$/i.test(w) ? "https://" + w.replace(/^https?:\/\//i, "") : "";
  return { wa: link || (wa ? "https://wa.me/" + wa : ""), tg };
}
function qrPage(res, id, raw) {
  const st = readJSON(statePath(id), null);
  let code = ""; try { code = decodeURIComponent(raw).toLowerCase(); } catch (e) {}
  const pr = st && (st.products || []).find(x => String((x && x.code) || "").toLowerCase() === code);
  const biz = (st && st.biz) || {}, l = contactLinks(biz);
  const q = pr && /^https:\/\/wa\.me\/\d+$/.test(l.wa) ? "?text=" + encodeURIComponent("Здравствуйте! Интересует: " + [pr.name, pr.color, pr.size].filter(Boolean).join(", ")) : "";
  const btn = (href, bg, label) => href ? '<a href="' + escH(href) + '" style="background:' + bg + '">' + label + "</a>" : "";
  const html = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escH(biz.name || "Nash Sklad") + '</title><style>body{margin:0;font:17px/1.4 system-ui,sans-serif;background:#fff6fa;color:#141a3a;display:flex;justify-content:center}main{width:100%;max-width:420px;padding:32px 20px;text-align:center}a{display:block;margin:12px 0;padding:16px;border-radius:14px;color:#fff;font-weight:700;text-decoration:none}p{color:#667091}</style></head><body><main><h1>' + escH(biz.name || "Nash Sklad") + "</h1>" +
    (pr ? "<p>" + escH([pr.name, pr.color, pr.size].filter(Boolean).join(" · ")) + "</p>" : "") +
    btn(l.wa ? l.wa + q : "", "#128c4b", "Написать в WhatsApp") + btn(l.tg, "#1c7ed6", "Написать в Telegram") +
    (biz.email ? "<p>Email: " + escH(biz.email) + "</p>" : "") +
    (l.wa || l.tg ? "" : "<p>Контакты пока не указаны.</p>") + "</main></body></html>";
  res.writeHead(st ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
  res.end(html);
}

/* ---------- маршруты ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    const p = u.pathname;
    const ip = clientIp(req);

    if (req.method === "OPTIONS") return send(res, 204, {});

    /* --- Версия (без авторизации, перечитывает файл каждый раз) --- */
    if (p === "/api/version" && req.method === "GET") {
      let ver = APP_VERSION;
      try {
        const idx = fs.readFileSync(path.join(APP, "index.html"), "utf8");
        const m = idx.match(/APP_VERSION\s*=\s*"([^"]+)"/);
        if (m) { ver = m[1]; APP_VERSION = ver; }
      } catch (e) {}
      return send(res, 200, { version: ver });
    }

    /* --- API --- */
    if (p === "/api/signup-code" && req.method === "POST") {
      const code = newSignupCode(ip);
      return code ? send(res, 200, { code }) : send(res, 429, { error: "wait" });
    }

    if (p === "/api/register" && req.method === "POST") {
      const b = JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}");
      const login = normLogin(b.login), pw = String(b.password || "");
      if (!login || !pw) return send(res, 400, { error: "empty" });
      if (pw.length < 4) return send(res, 400, { error: "short" });
      /* проверка кода приглашения */
      const inv = String(b.invite || "").trim().toUpperCase();
      const auto = signupValid(inv);
      if (!auto && !invites.codes.includes(inv)) return send(res, 403, { error: "bad_invite" });
      if (accounts.byLogin[login]) return send(res, 409, { error: "exists" });
      /* код одноразовый — использовали, удаляем */
      const used = auto ? { catalog: false } : useInvite(inv);
      if (auto) { delete signup[inv]; writeJSON(SIGNUP_FILE, signup); }
      const salt = makeSalt();
      const tariff = ["lite","pro","ultra"].includes(b.tariff) ? b.tariff : "pro";
      const acc = { id: accounts.nextId++, login, salt, hash: hashPw(pw, salt), email: String(b.email || "").trim(), created: Date.now(), inviteUsed: inv, blocked: false, paidUntil: 0, catalog: used.catalog, tariff };
      if (auto) { acc.paidUntil = Date.now() + TRIAL_DAYS * 86400000; acc.trial = true; }
      if (b.profile) acc.profile = cleanProfile(b.profile);
      accounts.byLogin[login] = acc; saveAccounts();
      fs.mkdirSync(bizDir(acc.id), { recursive: true });
      const tok = issueToken(acc.id, "owner", acc.login);
      /* Telegram-уведомление */
      const prof = acc.profile || {};
      const tName = tgEsc([prof.firstName, prof.lastName].filter(Boolean).join(" ") || login);
      const tShop = tgEsc(prof.shopName) || "—";
      const tPhone = tgEsc(prof.phone) || "—";
      const tTariff = { lite: "Лайт", pro: "Про", ultra: "Ультра" }[acc.tariff] || acc.tariff;
      tgSend(`🆕 <b>Новая регистрация</b>\n👤 ${tName}\n🏪 ${tShop}\n📱 ${tPhone}\n💎 Тариф: ${tTariff}\n${acc.trial ? "⏳ Пробный период " + TRIAL_DAYS + " дней" : ""}`);
      return send(res, 200, { token: tok, id: acc.id, login: acc.login, role: "owner", paidUntil: acc.paidUntil });
    }

    /* --- Промо-счётчик --- */
    if (req.method === "GET" && p === "/api/promo-slots") {
      const total = Object.values(accounts.byLogin).filter(a => !a.trial || a.tariff).length;
      const left = Math.max(0, PROMO_TOTAL - total);
      return send(res, 200, { left, total: PROMO_TOTAL });
    }

    /* --- Пробный режим (15 дней) --- */
    if (p === "/api/trial" && req.method === "POST") {
      const b = JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}");
      const phone = String(b.phone || "").trim();
      const lim = trialCheck(ip, phone);
      if (lim) return send(res, lim.code, { error: lim.error });
      const now = Date.now();
      let login; do { login = "trial_" + now.toString(36) + crypto.randomBytes(2).toString("hex"); } while (accounts.byLogin[login]);
      const pw = crypto.randomBytes(6).toString("hex");
      const salt = makeSalt();
      const acc = { id: accounts.nextId++, login, salt, hash: hashPw(pw, salt), email: "", phone, created: now, inviteUsed: "TRIAL", blocked: false, paidUntil: now + TRIAL_DAYS * 86400000, trial: true };
      accounts.byLogin[login] = acc; saveAccounts();
      fs.mkdirSync(bizDir(acc.id), { recursive: true });
      const tok = issueToken(acc.id, "owner", acc.login);
      tgSend(`👀 <b>Пробный режим</b>\n📱 ${tgEsc(phone) || "—"}\n⏳ ${TRIAL_DAYS} дней`);
      return send(res, 200, { token: tok, id: acc.id, login, role: "owner", paidUntil: acc.paidUntil });
    }

    if (p === "/api/login" && req.method === "POST") {
      if (rateBlocked(ip)) return send(res, 429, { error: "wait" });
      const b = JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}");
      const login = normLogin(b.login), pw = String(b.password || "");
      const acc = accounts.byLogin[login];
      if (acc && safeEq(acc.hash, hashPw(pw, acc.salt))) {
        rateOk(ip);
        const tok = issueToken(acc.id, "owner", acc.login);
        const now = Date.now();
        const expired = acc.paidUntil && acc.paidUntil > 0 && now > acc.paidUntil;
        return send(res, 200, { token: tok, id: acc.id, login: acc.login, email: acc.email || "", role: "owner", blocked: !!acc.blocked, paidUntil: acc.paidUntil || 0, expired: !!expired });
      }
      const set = sellerIndex.get(login);
      if (set) for (const bid of set) {
        const st = readJSON(statePath(bid), null);
        const x = st && (st.sellers || []).find(y => normLogin(y.login) === login);
        if (x && clientHashOk(x, login, pw)) {
          rateOk(ip);
          const role = x.r === "keeper" ? "keeper" : "seller";
          const tok = issueToken(bid, role, login);
          return send(res, 200, { token: tok, id: bid, login, role });
        }
      }
      rateFail(ip); return send(res, 401, { error: "bad" });
    }

    if (p === "/api/recover" && req.method === "POST") {
      if (rateBlocked(ip)) return send(res, 429, { error: "wait" });
      const b = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
      const login = normLogin(b.login), word = String(b.word || "").trim().toLowerCase(), pw = String(b.password || "");
      const acc = accounts.byLogin[login];
      const st = acc ? readJSON(statePath(acc.id), null) : null;
      const rec = st && st.auth && st.auth.rec;
      const ok = rec && rec.kind === "s" && safeEq(rec.hash, sha256(rec.salt + ":recovery:" + word));
      if (!ok) { rateFail(ip); return send(res, 401, { error: "bad" }); }
      if (pw.length < 4) return send(res, 400, { error: "short" });
      rateOk(ip);
      acc.salt = makeSalt(); acc.hash = hashPw(pw, acc.salt); saveAccounts();
      for (const t in tokens) if (tokens[t].id === acc.id && (tokens[t].role || "owner") === "owner") delete tokens[t];
      saveTokens();
      return send(res, 200, { ok: true });
    }

    const a = auth(req);

    if (p === "/api/logout" && req.method === "POST") {
      if (a) { delete tokens[a.token]; saveTokens(); }
      return send(res, 200, { ok: true });
    }

    if (p === "/api/me" && req.method === "GET") {
      if (!a) return send(res, 401, { error: "auth" });
      const acc = accById(a.id);
      return send(res, 200, { id: a.id, role: a.role, login: a.role === "owner" ? (acc ? acc.login : "") : a.login, email: acc && a.role === "owner" ? acc.email || "" : "" });
    }

    if (p === "/api/password" && req.method === "POST") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      const b = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
      const acc = accById(a.id); if (!acc) return send(res, 404, { error: "no_acc" });
      if (!safeEq(acc.hash, hashPw(String(b.old || ""), acc.salt))) return send(res, 401, { error: "bad" });
      const pw = String(b.password || ""); if (pw.length < 4) return send(res, 400, { error: "short" });
      const nl = normLogin(b.login || acc.login);
      if (nl !== acc.login && accounts.byLogin[nl]) return send(res, 409, { error: "exists" });
      delete accounts.byLogin[acc.login]; acc.login = nl;
      acc.salt = makeSalt(); acc.hash = hashPw(pw, acc.salt);
      if (typeof b.email === "string") acc.email = b.email.trim();
      accounts.byLogin[nl] = acc; saveAccounts();
      return send(res, 200, { ok: true, login: nl });
    }

    if (p === "/api/account/delete" && req.method === "POST") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      const b = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
      const acc = accById(a.id); if (!acc) return send(res, 404, { error: "no_acc" });
      if (!safeEq(acc.hash, hashPw(String(b.password || ""), acc.salt))) return send(res, 401, { error: "bad" });
      const del = path.join(DATA, "deleted"); fs.mkdirSync(del, { recursive: true });
      try { fs.renameSync(bizDir(acc.id), path.join(del, acc.id + "-" + Date.now())); } catch (e) {}
      delete accounts.byLogin[acc.login]; saveAccounts();
      for (const t in tokens) if (tokens[t].id === acc.id) delete tokens[t];
      saveTokens(); indexBiz(acc.id, null);
      return send(res, 200, { ok: true });
    }

    if (p === "/api/profile" && req.method === "POST") {
      if (!a || a.role !== "owner" || a.id === 1) return send(res, 403, { error: "forbidden" });
      const acc = accById(a.id); if (!acc) return send(res, 404, { error: "no_acc" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const pr = cleanProfile(b);
      if (!profileComplete(pr)) return send(res, 400, { error: "empty" });
      acc.profile = pr;
      if (typeof b.email === "string") acc.email = b.email.trim().slice(0, 120);
      saveAccounts();
      return send(res, 200, { ok: true });
    }

    /* --- коды приглашений (только главный аккаунт) --- */
    if (p === "/api/invites" || p === "/api/invites/delete") {
      if (!a || a.id !== 1 || a.role !== "owner") return send(res, 403, { error: "admin_only" });
      const list = () => ({ codes: invites.codes, noCat: invites.noCat || [] });
      if (p === "/api/invites" && req.method === "GET") return send(res, 200, list());
      if (req.method !== "POST") return send(res, 404, { error: "no_route" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      if (p === "/api/invites") {
        const code = genInviteCode();
        invites.codes.push(code);
        if (b.catalog === false) invites.noCat = (invites.noCat || []).concat(code);
        saveInvites();
        return send(res, 200, Object.assign({ code }, list()));
      }
      const c = String(b.code || "").trim().toUpperCase();
      invites.codes = invites.codes.filter(x => x !== c);
      invites.noCat = (invites.noCat || []).filter(x => x !== c);
      saveInvites();
      return send(res, 200, list());
    }

    /* SSE — живая синхронизация */
    if (p === "/api/events" && req.method === "GET") {
      if (!a) return send(res, 401, { error: "auth" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      });
      res.write("data: connected\n\n");
      sseAdd(a.id, res, a.token);
      /* keep-alive каждые 30 сек, чтобы не оборвался */
      const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch (e) { clearInterval(ka); } }, 30000);
      res.on("close", () => clearInterval(ka));
      return; /* не закрываем res — SSE */
    }

    if (p === "/api/state" && req.method === "GET") {
      if (!a) return send(res, 401, { error: "auth" });
      if (!(a.id === 1 && a.role === "owner")) markVisit("app", a.id + ":" + a.role + ":" + a.login);
      const sp = statePath(a.id);
      const data = readJSON(sp, null);
      let extra = {};
      if (a.role !== "owner") {
        const shop = accById(a.id);
        extra.expired = !!(shop && shop.paidUntil > 0 && Date.now() > shop.paidUntil);
      }
      if (a.role === "owner") {
        const acc = accById(a.id);
        if (acc) {
          extra.blocked = !!acc.blocked;
          if (acc.id !== 1) {
            extra.profile = fullProfile(acc, data);
            extra.needProfile = !profileComplete(acc.profile) && !String(acc.login).startsWith("trial_");
          }
          extra.paidUntil = acc.paidUntil || 0;
          const now = Date.now();
          extra.expired = !!(acc.paidUntil && acc.paidUntil > 0 && now > acc.paidUntil);
          if (acc.paidUntil && acc.paidUntil > 0 && !extra.expired) {
            const daysLeft = Math.ceil((acc.paidUntil - now) / 86400000);
            if (daysLeft <= 3) extra.expiringSoon = daysLeft;
          }
        }
      }
      return send(res, 200, Object.assign({ state: a.role === "owner" ? data : sanitize(data), updated: data ? (data.updated || 0) : 0, role: a.role }, extra));
    }

    if (p === "/api/state" && req.method === "PUT") {
      if (!a) return send(res, 401, { error: "auth" });
      /* блокировка / истёкшая оплата — только чтение */
      {
        const acc = accById(a.id);
        if (acc && acc.blocked && a.role === "owner") return send(res, 403, { error: "blocked" });
        if (acc && acc.paidUntil && acc.paidUntil > 0 && Date.now() > acc.paidUntil) return send(res, 403, { error: "expired" });
      }
      const raw = (await readBody(req, MAX_JSON)).toString("utf8");
      const b = JSON.parse(raw || "{}");
      const incoming = b.state;
      if (!incoming || typeof incoming !== "object") return send(res, 400, { error: "empty" });
      fs.mkdirSync(bizDir(a.id), { recursive: true });
      const sp = statePath(a.id);
      const cur = readJSON(sp, null);
      // последняя запись побеждает по полю updated, если клиент прислал старое — отдаём актуальное
      if (cur && (cur.updated || 0) > (incoming.updated || 0) && b.force !== true) {
        return send(res, 409, { error: "stale", state: a.role === "owner" ? cur : sanitize(cur), updated: cur.updated || 0 });
      }
      if (a.role !== "owner") { incoming.auth = cur ? cur.auth : incoming.auth; incoming.sellers = cur ? cur.sellers : []; }
      writeJSON(sp, incoming);
      indexBiz(a.id, incoming);
      sseNotify(a.id, a.token);
      return send(res, 200, { ok: true, updated: incoming.updated || 0 });
    }

    if (p === "/api/photo" && req.method === "POST") {
      if (!a) return send(res, 401, { error: "auth" });
      const raw = (await readBody(req, MAX_PHOTO + 1024)).toString("utf8");
      let b; try { b = JSON.parse(raw || "{}"); } catch (e) { return send(res, 400, { error: "bad" }); }
      let dataUrl = String(b.data || "");
      const m = dataUrl.match(/^data:(image\/\w+);base64,(.+)$/);
      if (!m) return send(res, 400, { error: "format" });
      const buf = Buffer.from(m[2], "base64");
      if (buf.length > MAX_PHOTO) return send(res, 413, { error: "big" });
      const ext = m[1] === "image/png" ? "png" : m[1] === "image/webp" ? "webp" : "jpg";
      const name = crypto.randomBytes(16).toString("hex") + "." + ext;
      fs.writeFileSync(path.join(photoDir(a.id), name), buf);
      const out = { url: "/photos/" + a.id + "/" + name };
      /* сжатая копия для приложения (оригинал остаётся для каталога) */
      const small = saveThumb(a.id, name.replace(/\.\w+$/, ""), b.thumb);
      if (small) out.thumb = small;
      return send(res, 200, out);
    }

    /* какие оригиналы уже имеют сжатую копию */
    if (p === "/api/photo/thumbs" && req.method === "GET") {
      if (!a) return send(res, 401, { error: "auth" });
      let have = [];
      try { have = fs.readdirSync(photoDir(a.id)).filter(f => /^[a-f0-9]+-s\.jpg$/i.test(f)).map(f => f.slice(0, -6)); } catch (e) {}
      return send(res, 200, { have });
    }

    /* сжатая копия для уже загруженного фото (её делает приложение владельца) */
    if (p === "/api/photo/thumb" && req.method === "POST") {
      if (!a) return send(res, 401, { error: "auth" });
      if (a.role !== "owner") return send(res, 403, { error: "forbidden" });
      let b; try { b = JSON.parse((await readBody(req, 400 * 1024)).toString("utf8") || "{}"); } catch (e) { return send(res, 400, { error: "bad" }); }
      const m = /^\/photos\/(\d+)\/([a-f0-9]+)\.(png|jpg|jpeg|webp)$/i.exec(String(b.url || ""));
      if (!m || m[1] !== String(a.id)) return send(res, 400, { error: "url" });
      if (!fs.existsSync(path.join(photoDir(a.id), m[2] + "." + m[3].toLowerCase()))) return send(res, 404, { error: "no_photo" });
      const small = saveThumb(a.id, m[2], b.data);
      return small ? send(res, 200, { ok: true, thumb: small }) : send(res, 400, { error: "format" });
    }


    /* --- Админ: управление предпринимателями (только account id=1) --- */
    const isAdmin = a && a.id === 1 && a.role === "owner";

    if (p === "/api/admin/users" && req.method === "GET") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const users = [];
      for (const [login, acc] of Object.entries(accounts.byLogin)) {
        if (acc.id === 1) continue; // пропускаем самого админа
        const st = readJSON(statePath(acc.id), null);
        const biz = (st && st.biz) || {};
        const pr = fullProfile(acc, st);
        users.push({
          id: acc.id, login: acc.login,
          name: pr.shopName || biz.name || "", phone: pr.phone,
          firstName: pr.firstName, lastName: pr.lastName, brand: pr.brand, wa: pr.wa, email: pr.email,
          city: pr.city, market: pr.market,
          row: pr.row, spot: pr.spot,
          created: acc.created || 0,
          blocked: !!acc.blocked,
          expired: acc.paidUntil ? acc.paidUntil < Date.now() : false,
          paidUntil: acc.paidUntil || 0,
          inviteUsed: acc.inviteUsed || "",
          catalog: hasCatalog(acc)
        });
      }
      users.sort((a, b) => b.created - a.created);
      return send(res, 200, { users });
    }

    if (p === "/api/admin/catalog" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const acc = accById(+b.userId);
      if (!acc || acc.id === 1) return send(res, 404, { error: "not_found" });
      acc.catalog = !!b.on; saveAccounts();
      return send(res, 200, { ok: true });
    }

    if (p === "/api/admin/block" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const acc = accById(+(b.userId || b.id));
      if (!acc || acc.id === 1) return send(res, 404, { error: "not_found" });
      acc.blocked = true; saveAccounts();
      return send(res, 200, { ok: true });
    }

    if (p === "/api/admin/unblock" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const acc = accById(+(b.userId || b.id));
      if (!acc || acc.id === 1) return send(res, 404, { error: "not_found" });
      acc.blocked = false; saveAccounts();
      return send(res, 200, { ok: true });
    }

    if (p === "/api/admin/delete" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const acc = accById(+(b.userId || b.id));
      if (!acc || acc.id === 1) return send(res, 404, { error: "not_found" });
      const del = path.join(DATA, "deleted"); fs.mkdirSync(del, { recursive: true });
      try { fs.renameSync(bizDir(acc.id), path.join(del, acc.id + "-" + Date.now())); } catch (e) {}
      delete accounts.byLogin[acc.login]; saveAccounts();
      for (const t in tokens) if (tokens[t].id === acc.id) delete tokens[t];
      saveTokens(); indexBiz(acc.id, null);
      return send(res, 200, { ok: true });
    }

    /* --- Пользователь: продлить по коду приглашения --- */
    if (p === "/api/renew" && req.method === "POST") {
      if (!a || a.role !== "owner" || a.id === 1) return send(res, 403, { error: "forbidden" });
      if (rateBlocked(ip)) return send(res, 429, { error: "wait" });
      const acc = accById(a.id);
      if (!acc) return send(res, 404, { error: "not_found" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const inv = String(b.invite || "").trim().toUpperCase();
      const used = useInvite(inv);
      if (!used) { rateFail(ip); return send(res, 403, { error: "bad_invite" }); }
      rateOk(ip);
      acc.catalog = used.catalog;
      const now = Date.now();
      const base = (acc.paidUntil && acc.paidUntil > now) ? acc.paidUntil : now;
      acc.paidUntil = base + RENEW_DAYS * 86400000;
      acc.trial = false; acc.inviteUsed = inv;
      saveAccounts();
      return send(res, 200, { ok: true, paidUntil: acc.paidUntil });
    }

    if (p === "/api/admin/extend" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const acc = accById(+(b.userId || b.id));
      if (!acc || acc.id === 1) return send(res, 404, { error: "not_found" });
      const days = parseInt(b.days || "30", 10);
      if (isNaN(days) || days < 1 || days > 365) return send(res, 400, { error: "bad_days" });
      const now = Date.now();
      const base = (acc.paidUntil && acc.paidUntil > now) ? acc.paidUntil : now;
      acc.paidUntil = base + days * 86400000;
      acc.blocked = false; // разблокировать при продлении
      saveAccounts();
      return send(res, 200, { ok: true, paidUntil: acc.paidUntil });
    }

    if (p === "/api/admin/set-paid" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const acc = accById(+(b.userId || b.id));
      if (!acc || acc.id === 1) return send(res, 404, { error: "not_found" });
      const ts = Number(b.paidUntil);
      if (!ts || isNaN(ts)) return send(res, 400, { error: "bad_date" });
      acc.paidUntil = ts;
      saveAccounts();
      return send(res, 200, { ok: true, paidUntil: acc.paidUntil });
    }

    /* --- фото (отдаём по неугадываемому имени) --- */
    if (p.startsWith("/photos/") && req.method === "GET") {
      const parts = p.split("/").filter(Boolean); // photos, <id>, <file>
      if (parts.length === 3 && /^\d+$/.test(parts[1]) && /^[a-f0-9]+(-s)?\.(png|jpg|jpeg|webp)$/i.test(parts[2])) {
        const file = path.join(bizDir(parts[1]), "photos", parts[2]);
        return serveFile(res, file, false, req);
      }
      res.writeHead(404); return res.end();
    }

    /* --- Каталог: у каждого магазина свой; оптовые цены по разрешению --- */
    const shopInfo = acc => {
      const st = readJSON(statePath(acc.id), null), biz = (st && st.biz) || {};
      return { st, biz, id: acc.id, name: biz.name || "Магазин", inDir: !!biz.inDir };
    };
    const liveShop = id => { const acc = accById(id); return catalogLive(acc) ? shopInfo(acc) : null; };
    const readBodyObj = async () => JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");

    if (p === "/api/catalog/products" && req.method === "GET") {
      const shop = liveShop(+(u.searchParams.get("shop") || 1));
      if (!shop) return send(res, 404, { error: "no_shop" });
      const ws = wsByToken(req.headers["x-ws-token"]);
      const approved = !!ws && ws.shops[shop.id] === "ok";
      markVisit("cat", ws ? "ws:" + ws.id : ip + "|" + (req.headers["user-agent"] || ""));
      const st = shop.st || {}, links = contactLinks(shop.biz);
      const photos = (st.photos && typeof st.photos === "object") ? st.photos : {};
      /* только серверные фото (не dataURL) */
      const photoOf = x => {
        /* ключ такой же, как в приложении (colorKey): название|артикул|цвет */
        const url = photos[[x.name, x.sku, x.color].map(v => String(v || "").trim().toLowerCase()).join("|")] || "";
        return String(url).startsWith("/") ? url : "";
      };
      const coverPhotos = (st.coverPhotos && typeof st.coverPhotos === "object") ? st.coverPhotos : {};
      const seen = new Map(); // модель = name+sku
      let order = 0;
      const prods = st.products || [];
      for (let i = prods.length - 1; i >= 0; i--) {
        const prod = prods[i];
        if (!prod || !prod.name) continue;
        const mk = [prod.name, prod.sku || ""].map(v => String(v || "").trim().toLowerCase()).join("|");
        let item = seen.get(mk);
        if (!item) {
          item = { name: prod.name, sku: prod.sku || "", variants: [], price: approved ? (prod.sell || 0) : (prod.retail || prod.sell || 0), seller: shop.name, wa: links.wa, tg: links.tg, sizes: "", colors: "", _order: order++ };
          if (prod.description) item.desc = prod.description;
          if (prod.composition) item.composition = prod.composition;
          if (prod.sizerange) item.sizerange = prod.sizerange;
          /* обложка модели */
          const coverUrl = coverPhotos[mk] || "";
          if (coverUrl && String(coverUrl).startsWith("/")) item.photo = coverUrl;
          seen.set(mk, item);
        }
        if (prod.size && !item.sizes.split(", ").includes(prod.size)) item.sizes += (item.sizes ? ", " : "") + prod.size;
        if (prod.color && !item.colors.split(", ").includes(prod.color)) item.colors += (item.colors ? ", " : "") + prod.color;
        const color = prod.color || "", size = String(prod.size || "");
        const stock = Math.max(0, prod.stock || 0);
        const ex = item.variants.find(v => v.color === color && v.size === size);
        if (ex) { ex.stock = (ex.stock || 0) + stock; }
        else item.variants.push({ color, size, stock });
        const ph = photoOf(prod);
        if (ph && !(item.photos || []).includes(ph)) {
          (item.photos = item.photos || []).push(ph);
          if (!item.photo) item.photo = ph;
        }
        if (!item.desc && prod.description) item.desc = prod.description;
        if (!item.composition && prod.composition) item.composition = prod.composition;
        if (!item.sizerange && prod.sizerange) item.sizerange = prod.sizerange;
      }
      const result = [...seen.values()].sort((a, b) => a._order - b._order);
      result.forEach(x => delete x._order);
      return send(res, 200, { products: result, approved, shop: { id: shop.id, name: shop.name, wa: links.wa, tg: links.tg, logo: (shop.biz && shop.biz.logo) || "" } });
    }

    /* общий список магазинов (только те, кто сам включил показ) */
    if (p === "/api/catalog/shops" && req.method === "GET") {
      const ws = wsByToken(req.headers["x-ws-token"]);
      const shops = [];
      for (const acc of Object.values(accounts.byLogin)) {
        if (!catalogLive(acc)) continue;
        const s = shopInfo(acc);
        if (s.inDir) shops.push({ id: s.id, name: s.name, access: (ws && ws.shops[s.id]) || "" });
      }
      const main = accById(1);
      return send(res, 200, { shops, adminWa: main ? contactLinks(shopInfo(main).biz).wa : "" });
    }

    if (p === "/api/catalog/register" && req.method === "POST") {
      const b = await readBodyObj();
      const name = String(b.name || "").trim().slice(0, 80);
      const city = String(b.city || "").trim().slice(0, 80);
      const phone = String(b.phone || "").trim().slice(0, 30);
      const shop = liveShop(+(b.shop || 1));
      if (!name || !city || !phone) return send(res, 400, { error: "fields" });
      if (!shop) return send(res, 404, { error: "no_shop" });
      /* по одному номеру чужой токен не выдаём */
      if (wholesalers.list.some(w => w.phone === phone)) return send(res, 409, { error: "exists" });
      const token = newToken();
      wholesalers.list.push({ id: wholesalers.nextId++, name, city, phone, token, shops: { [shop.id]: "pending" }, created: Date.now() });
      saveWholesalers();
      return send(res, 200, { ok: true, token, approved: false });
    }

    /* вход оптовика по номеру телефона */
    if (p === "/api/catalog/login" && req.method === "POST") {
      const b = await readBodyObj();
      const phone = String(b.phone || "").trim();
      if (!phone) return send(res, 400, { error: "fields" });
      const ws = wholesalers.list.find(w => w.phone === phone);
      if (!ws) return send(res, 404, { error: "not_found" });
      /* новый токен при каждом входе — старое устройство теряет доступ */
      ws.token = newToken(); saveWholesalers();
      const shopId = +(b.shop || 1);
      const access = ws.shops[shopId] || "";
      return send(res, 200, { ok: true, token: ws.token, name: ws.name, approved: access === "ok" });
    }

    /* уже зарегистрированный оптовик просит доступ к ещё одному магазину */
    if (p === "/api/catalog/request" && req.method === "POST") {
      const ws = wsByToken(req.headers["x-ws-token"]);
      if (!ws) return send(res, 404, { error: "not_found" });
      const b = await readBodyObj();
      const shop = liveShop(+b.shop);
      if (!shop || (b.paid && !shop.inDir)) return send(res, 404, { error: "no_shop" });
      if (!ws.shops[shop.id]) { ws.shops[shop.id] = b.paid && shop.id !== 1 ? "pending_paid" : "pending"; saveWholesalers(); }
      return send(res, 200, { access: ws.shops[shop.id] });
    }

    if (p === "/api/catalog/status" && req.method === "GET") {
      const token = req.headers["x-ws-token"];
      if (!token) return send(res, 401, { error: "no_token" });
      const ws = wsByToken(token);
      if (!ws) return send(res, 404, { error: "not_found" });
      const access = ws.shops[+(u.searchParams.get("shop") || 1)] || "";
      return send(res, 200, { approved: access === "ok", access, name: ws.name });
    }

    /* --- Уведомления (колокольчик) --- */
    if (p === "/api/notifications" && req.method === "GET") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      const items = [];
      // pending wholesalers for this shop
      for (const w of wholesalers.list) {
        if (w.shops[a.id] === "pending") {
          items.push({ type: "ws_pending", id: w.id, name: w.name, city: w.city, phone: w.phone, ts: w.created || 0 });
        }
      }
      // admin (id=1): also pending_paid wholesalers across all shops
      if (a.id === 1) {
        for (const w of wholesalers.list) {
          for (const [sid, st] of Object.entries(w.shops)) {
            if (st === "pending_paid") {
              const shop = accById(+sid);
              items.push({ type: "ws_paid", id: w.id, name: w.name, city: w.city, phone: w.phone, shopName: shop ? shop.login : sid, ts: w.created || 0 });
            }
          }
        }
      }
      items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      return send(res, 200, { items });
    }

    /* владелец магазина: своя ссылка и свои оптовики */
    if (p === "/api/shop/catalog" && req.method === "GET") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      return send(res, 200, {
        on: hasCatalog(accById(a.id)), id: a.id,
        wholesalers: wholesalers.list.filter(w => w.shops[a.id] === "ok" || w.shops[a.id] === "pending")
          .map(w => ({ id: w.id, name: w.name, city: w.city, phone: w.phone, access: w.shops[a.id] }))
      });
    }
    if (p === "/api/shop/wholesaler" && req.method === "POST") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      const b = await readBodyObj();
      const ws = wholesalers.list.find(w => w.id === +b.id);
      /* платные заявки (pending_paid) магазин не видит и не решает */
      if (!ws || !["ok", "pending"].includes(ws.shops[a.id])) return send(res, 404, { error: "not_found" });
      if (b.ok) ws.shops[a.id] = "ok"; else delete ws.shops[a.id];
      saveWholesalers();
      return send(res, 200, { ok: true });
    }

    // Админ: все оптовики и их доступы
    if (p === "/api/admin/wholesalers" && req.method === "GET") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const shops = Object.values(accounts.byLogin).filter(catalogLive).map(shopInfo)
        .map(s => ({ id: s.id, name: s.name, inDir: s.inDir }));
      return send(res, 200, { wholesalers: wholesalers.list.map(({ token, ...w }) => w), shops });
    }

    // Админ: открыть или закрыть доступ к магазину
    if (p === "/api/admin/wholesaler/access" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = await readBodyObj();
      const ws = wholesalers.list.find(w => w.id === +b.id);
      const shop = +b.shop;
      if (!ws || !accById(shop)) return send(res, 404, { error: "not_found" });
      if (b.ok) ws.shops[shop] = "ok"; else delete ws.shops[shop];
      saveWholesalers();
      return send(res, 200, { ok: true });
    }

    // Админ: удалить оптовика
    if (p === "/api/admin/wholesaler/delete" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const idx = wholesalers.list.findIndex(w => w.id === +b.id);
      if (idx === -1) return send(res, 404, { error: "not_found" });
      wholesalers.list.splice(idx, 1);
      saveWholesalers();
      return send(res, 200, { ok: true });
    }

    /* --- Telegram настройки (admin) --- */
    if (p === "/api/admin/telegram" && req.method === "GET") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      return send(res, 200, { botToken: tgConf.botToken ? "***" + tgConf.botToken.slice(-6) : "", chatId: tgConf.chatId });
    }
    if (p === "/api/admin/telegram" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      if (b.botToken !== undefined) tgConf.botToken = String(b.botToken).trim();
      if (b.chatId !== undefined) tgConf.chatId = String(b.chatId).trim();
      saveTg();
      const r = await tgSend("✅ Telegram-уведомления подключены к Наш Склад!");
      return send(res, 200, { ok: true, sent: r.ok, error: r.ok ? "" : r.error });
    }
    if (p === "/api/admin/telegram/test" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const r = await tgSend("🔔 Тестовое уведомление из Наш Склад");
      return send(res, 200, { ok: r.ok, error: r.ok ? "" : r.error });
    }

    /* открытая статистика для виджета: только числа */
    if (p === "/api/stats" && req.method === "GET") return send(res, 200, statsSummary(), { "Cache-Control": "no-store" });

    if (p.startsWith("/api/")) return send(res, 404, { error: "no_route" });

    /* --- QR с этикетки, открытый обычной камерой: контакты магазина --- */
    const qm = /^\/q\/(\d+)\/([^\/]+)$/.exec(p);
    if (req.method === "GET" && qm) return qrPage(res, +qm[1], qm[2]);

    /* --- статика приложения --- */
    if (req.method === "GET") {
      let rel = decodeURIComponent(p);
      if (rel === "/" || rel === "") rel = "/index.html";
      if (/^\/catalog(\/\d*)?$/.test(rel)) rel = "/catalog.html";
      const file = safeJoin(APP, rel);
      if (!file) { res.writeHead(400); return res.end(); }
      return serveFile(res, file, true, req);
    }

    send(res, 404, { error: "no_route" });
  } catch (e) {
    if (e && e.message === "too_big") return send(res, 413, { error: "big" });
    console.error("REQUEST ERROR:", req.method, req.url, e);
    try { send(res, 500, { error: "server" }); } catch (_) {}
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("Онлайн Склад сервер на 127.0.0.1:" + PORT + ", данные: " + DATA);
});
