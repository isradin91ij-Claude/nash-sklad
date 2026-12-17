"use strict";
/*
 * Онлайн Склад — серверная программа.
 * Чистый Node.js, без внешних зависимостей (крутится на 1 ГБ RAM).
 * Хранит данные каждого предпринимателя отдельно, фото — файлами на сервере.
 * Пароли хранятся только в виде криптографического хэша (scrypt), не в открытом виде.
 */
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "3000", 10);
const DATA = process.env.DATA || path.join(__dirname, "data");
const APP = process.env.APP || path.join(__dirname, "app");
const BIZ = path.join(DATA, "biz");
const ACCOUNTS_FILE = path.join(DATA, "accounts.json");
const TOKENS_FILE = path.join(DATA, "tokens.json");
const INVITES_FILE = path.join(DATA, "invites.json");
const WHOLESALERS_FILE = path.join(DATA, "wholesalers.json");
const CONFIG_FILE = path.join(DATA, "config.json");

const MAX_JSON = 9 * 1024 * 1024;   // состояние склада (пока с фото внутри)
const MAX_PHOTO = 5 * 1024 * 1024;  // одно фото
const TOKEN_TTL = 120 * 24 * 3600 * 1000; // 120 дней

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
function genInviteCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) code += chars[bytes[i] % chars.length];
  return code.slice(0, 3) + "-" + code.slice(3);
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
function serveFile(res, file, fallbackHtml) {
  fs.readFile(file, (err, buf) => {
    if (err) {
      if (fallbackHtml) return serveFile(res, path.join(APP, "index.html"), false);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Not found"); return;
    }
    const ext = path.extname(file).toLowerCase();
    const isSW = file.endsWith("sw.js");
    const cc = isSW ? "no-cache, no-store, must-revalidate" : (ext === ".html" || ext === ".js" || ext === ".webmanifest") ? "no-cache, must-revalidate" : "public, max-age=86400";
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Content-Length": buf.length, "Cache-Control": cc });
    res.end(buf);
  });
}
function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  if (p !== base && !p.startsWith(base + path.sep)) return null;
  return p;
}

/* ---------- маршруты ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    const p = u.pathname;
    const ip = clientIp(req);

    if (req.method === "OPTIONS") return send(res, 204, {});

    /* --- API --- */
    if (p === "/api/register" && req.method === "POST") {
      const b = JSON.parse((await readBody(req, MAX_JSON)).toString("utf8") || "{}");
      const login = normLogin(b.login), pw = String(b.password || "");
      if (!login || !pw) return send(res, 400, { error: "empty" });
      if (pw.length < 4) return send(res, 400, { error: "short" });
      /* проверка кода приглашения */
      const inv = String(b.invite || "").trim().toUpperCase();
      const idx = invites.codes.indexOf(inv);
      if (idx === -1) return send(res, 403, { error: "bad_invite" });
      if (accounts.byLogin[login]) return send(res, 409, { error: "exists" });
      /* код одноразовый — использовали, удаляем */
      invites.codes.splice(idx, 1); saveInvites();
      const salt = makeSalt();
      const acc = { id: accounts.nextId++, login, salt, hash: hashPw(pw, salt), email: String(b.email || "").trim(), created: Date.now(), inviteUsed: inv, blocked: false, paidUntil: 0 };
      accounts.byLogin[login] = acc; saveAccounts();
      fs.mkdirSync(bizDir(acc.id), { recursive: true });
      const tok = issueToken(acc.id, "owner", acc.login);
      return send(res, 200, { token: tok, id: acc.id, login: acc.login, role: "owner" });
    }

    /* --- Пробный режим (3 дня) --- */
    if (p === "/api/trial" && req.method === "POST") {
      const now = Date.now();
      const login = "trial_" + now.toString(36);
      const pw = crypto.randomBytes(6).toString("hex");
      const salt = makeSalt();
      const acc = { id: accounts.nextId++, login, salt, hash: hashPw(pw, salt), email: "", created: now, inviteUsed: "TRIAL", blocked: false, paidUntil: now + 3 * 86400000, trial: true };
      accounts.byLogin[login] = acc; saveAccounts();
      fs.mkdirSync(bizDir(acc.id), { recursive: true });
      const tok = issueToken(acc.id, "owner", acc.login);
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

    /* --- коды приглашений (только owner) --- */
    if (p === "/api/invites" && req.method === "GET") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      return send(res, 200, { codes: invites.codes });
    }
    if (p === "/api/invites" && req.method === "POST") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      const code = genInviteCode();
      invites.codes.push(code); saveInvites();
      return send(res, 200, { code, codes: invites.codes });
    }
    if (p === "/api/invites/delete" && req.method === "POST") {
      if (!a || a.role !== "owner") return send(res, 403, { error: "owner_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const c = String(b.code || "").trim().toUpperCase();
      const idx = invites.codes.indexOf(c);
      if (idx !== -1) { invites.codes.splice(idx, 1); saveInvites(); }
      return send(res, 200, { codes: invites.codes });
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
      const sp = statePath(a.id);
      const data = readJSON(sp, null);
      let extra = {};
      if (a.role === "owner") {
        const acc = accById(a.id);
        if (acc) {
          extra.blocked = !!acc.blocked;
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
      if (a.role === "owner") {
        const acc = accById(a.id);
        if (acc && acc.blocked) return send(res, 403, { error: "blocked" });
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
      return send(res, 200, { url: "/photos/" + a.id + "/" + name });
    }

    /* --- Убрать фон (Leonardo.AI API — преемник remove.bg) --- */
    if (p === "/api/remove-bg" && req.method === "POST") {
      if (!a) return send(res, 401, { error: "auth" });
      const cfg = getConfig();
      const apiKey = cfg.removeBgKey || process.env.REMOVE_BG_KEY || "";
      if (!apiKey) return send(res, 501, { error: "no_api_key" });

      const raw = (await readBody(req, MAX_PHOTO + 1024)).toString("utf8");
      let b; try { b = JSON.parse(raw || "{}"); } catch (e) { return send(res, 400, { error: "bad" }); }
      const imgSrc = String(b.image || "");
      if (!imgSrc) return send(res, 400, { error: "no_image" });

      try {
        /* Получаем base64 фото для Leonardo */
        let imgB64;
        if (imgSrc.startsWith("data:")) {
          const m = imgSrc.match(/^data:image\/\w+;base64,(.+)$/);
          if (!m) return send(res, 400, { error: "format" });
          imgB64 = m[1];
        } else if (imgSrc.startsWith("/photos/")) {
          const parts = imgSrc.split("/").filter(Boolean);
          if (parts.length !== 3) return send(res, 400, { error: "bad_path" });
          const fpath = path.join(BIZ, parts[1], "photos", parts[2]);
          const realPath = path.resolve(fpath);
          if (!realPath.startsWith(path.resolve(BIZ))) return send(res, 400, { error: "bad_path" });
          if (!fs.existsSync(realPath)) return send(res, 404, { error: "not_found" });
          imgB64 = fs.readFileSync(realPath).toString("base64");
        } else {
          return send(res, 400, { error: "format" });
        }

        /* Вызов Leonardo.AI Sync API (remove-bg) через BASE64 */
        const https = require("https");
        const bodyJson = JSON.stringify({
          model: "remove-bg",
          ephemeral: true,
          public: false,
          parameters: {
            size: "auto",
            type: "auto",
            format: "png",
            guidances: {
              image_reference: [{
                image: { type: "BASE64", data: imgB64 }
              }]
            }
          }
        });

        const leoRes = await new Promise((resolve, reject) => {
          const r2 = https.request({
            hostname: "cloud.leonardo.ai",
            path: "/api/rest/v2/generationssync",
            method: "POST",
            headers: {
              "Authorization": "Bearer " + apiKey,
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(bodyJson)
            },
            timeout: 60000
          }, (resp) => {
            const chunks = [];
            resp.on("data", c => chunks.push(c));
            resp.on("end", () => {
              const full = Buffer.concat(chunks).toString("utf8");
              let parsed;
              try { parsed = JSON.parse(full); } catch (e) { return reject(new Error("bad json: " + full.slice(0, 200))); }
              if (parsed.errors && parsed.errors.length) {
                return reject(new Error(JSON.stringify(parsed.errors).slice(0, 300)));
              }
              if (resp.statusCode === 200 || resp.statusCode === 201) {
                resolve(parsed);
              } else {
                reject(new Error("leonardo " + resp.statusCode + ": " + full.slice(0, 300)));
              }
            });
          });
          r2.on("timeout", () => { r2.destroy(); reject(new Error("timeout 60s")); });
          r2.on("error", reject);
          r2.write(bodyJson);
          r2.end();
        });

        /* Извлекаем URL результата из ответа Leonardo */
        console.log("leonardo full response:", JSON.stringify(leoRes).slice(0, 1000));
        let resultImgUrl;
        /* Пробуем все известные пути в ответе */
        const paths = [
          leoRes?.generateSync?.results,
          leoRes?.generateSync?.generated_images,
          leoRes?.results,
          leoRes?.generated_images,
          leoRes?.generatedImages,
          leoRes?.generations?.[0]?.generated_images,
          leoRes?.output?.images
        ];
        for (const arr of paths) {
          if (Array.isArray(arr) && arr.length && (arr[0].url || arr[0].uri)) {
            resultImgUrl = arr[0].url || arr[0].uri;
            break;
          }
        }
        if (!resultImgUrl && typeof leoRes.url === "string") resultImgUrl = leoRes.url;
        if (!resultImgUrl && typeof leoRes.uri === "string") resultImgUrl = leoRes.uri;
        if (!resultImgUrl) {
          const resStr = JSON.stringify(leoRes).slice(0, 800);
          console.error("leonardo response (no url found):", resStr);
          throw new Error("no result url — resp: " + resStr);
        }

        /* Скачиваем результат */
        const resultBuf = await new Promise((resolve, reject) => {
          const dl = (u) => {
            const mod = u.startsWith("https") ? https : require("http");
            mod.get(u, (resp) => {
              if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
                return dl(resp.headers.location);
              }
              const chunks = [];
              resp.on("data", c => chunks.push(c));
              resp.on("end", () => resolve(Buffer.concat(chunks)));
            }).on("error", reject);
          };
          dl(resultImgUrl);
        });

        const name = crypto.randomBytes(16).toString("hex") + ".png";
        fs.writeFileSync(path.join(photoDir(a.id), name), resultBuf);
        const url = "/photos/" + a.id + "/" + name;
        return send(res, 200, { url });
      } catch (e) {
        console.error("remove-bg error:", e.message || e);
        return send(res, 500, { error: "api_fail", detail: String(e.message || "").slice(0, 100) });
      }
    }

    /* --- Админ: настройки API-ключей (только account id=1) --- */
    if (p === "/api/admin/config" && req.method === "GET") {
      const isAdm = a && a.id === 1 && a.role === "owner";
      if (!isAdm) return send(res, 403, { error: "admin_only" });
      const cfg = getConfig();
      return send(res, 200, { removeBgKey: cfg.removeBgKey ? "***" + cfg.removeBgKey.slice(-4) : "" });
    }
    if (p === "/api/admin/config" && req.method === "POST") {
      const isAdm = a && a.id === 1 && a.role === "owner";
      if (!isAdm) return send(res, 403, { error: "admin_only" });
      const raw = (await readBody(req, 4096)).toString("utf8");
      let b; try { b = JSON.parse(raw || "{}"); } catch (e) { return send(res, 400, { error: "bad" }); }
      const cfg = getConfig();
      if (typeof b.removeBgKey === "string") cfg.removeBgKey = b.removeBgKey.trim();
      saveConfig(cfg);
      return send(res, 200, { ok: true });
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
        users.push({
          id: acc.id, login: acc.login,
          name: biz.name || "", phone: biz.phone || "",
          city: biz.city || "", market: biz.market || "",
          row: biz.row || "", spot: biz.spot || "",
          created: acc.created || 0,
          blocked: !!acc.blocked,
          paidUntil: acc.paidUntil || 0,
          inviteUsed: acc.inviteUsed || ""
        });
      }
      users.sort((a, b) => b.created - a.created);
      return send(res, 200, { users });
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
      if (parts.length === 3 && /^\d+$/.test(parts[1]) && /^[a-f0-9]+\.(png|jpg|jpeg|webp)$/i.test(parts[2])) {
        const file = path.join(bizDir(parts[1]), "photos", parts[2]);
        return serveFile(res, file, false);
      }
      res.writeHead(404); return res.end();
    }

    /* --- Каталог: публичные и оптовые API --- */
    if (p === "/api/catalog/products" && req.method === "GET") {
      // Собираем товары из всех бизнесов
      const wsToken = req.headers["x-ws-token"];
      let wsApproved = false;
      if (wsToken) {
        const ws = wholesalers.list.find(w => w.token === wsToken);
        if (ws && ws.approved) wsApproved = true;
      }
      const products = [];
      try {
        const dirs = fs.readdirSync(BIZ);
        for (const d of dirs) {
          if (!/^\d+$/.test(d)) continue;
          const st = readJSON(path.join(BIZ, d, "state.json"), null);
          if (!st || !st.products) continue;
          const bizName = (st.biz && st.biz.name) || "";
          const photos = (st.photos && typeof st.photos === "object") ? st.photos : {};
          // Собираем уникальные модели (группируем по name+sku)
          const seen = new Map();
          for (const prod of st.products) {
            if (!prod || !prod.name) continue;
            if (prod.stock <= 0) continue; // нет на складе — не показываем
            const mk = (prod.name || "") + "|" + (prod.sku || "");
            if (!seen.has(mk)) {
              const colorKey = (prod.name || "").toLowerCase().trim() + "||" + (prod.color || "").toLowerCase().trim();
              const photoUrl = photos[colorKey] || "";
              // Используем только серверные фото (не dataURL)
              const photo = (photoUrl && photoUrl.startsWith("/")) ? photoUrl : "";
              const item = {
                name: prod.name,
                price: prod.retail || prod.sell || 0,
                seller: bizName,
                sizes: prod.size || "",
                colors: prod.color || ""
              };
              if (photo) { item.photo = photo; item.photos = [photo]; }
              if (wsApproved) {
                item.wholesalePrice = prod.sell || 0;
              }
              seen.set(mk, item);
            } else {
              // Добавляем размеры/цвета к существующей модели
              const item = seen.get(mk);
              if (prod.size && !item.sizes.includes(prod.size)) {
                item.sizes += (item.sizes ? ", " : "") + prod.size;
              }
              if (prod.color && !item.colors.includes(prod.color)) {
                item.colors += (item.colors ? ", " : "") + prod.color;
                // Добавляем фото этого цвета
                const colorKey = (prod.name || "").toLowerCase().trim() + "||" + (prod.color || "").toLowerCase().trim();
                const photoUrl = photos[colorKey] || "";
                if (photoUrl && photoUrl.startsWith("/")) {
                  if (!item.photos) item.photos = [];
                  item.photos.push(photoUrl);
                  if (!item.photo) item.photo = photoUrl;
                }
              }
            }
          }
          for (const item of seen.values()) products.push(item);
        }
      } catch (e) {}
      return send(res, 200, { products, approved: wsApproved });
    }

    if (p === "/api/catalog/register" && req.method === "POST") {
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const name = String(b.name || "").trim();
      const city = String(b.city || "").trim();
      const phone = String(b.phone || "").trim();
      if (!name || !city || !phone) return send(res, 400, { error: "fields" });
      // Проверка на дубликат по номеру
      const exists = wholesalers.list.find(w => w.phone === phone);
      if (exists) return send(res, 409, { error: "exists", token: exists.token, approved: !!exists.approved });
      const token = newToken();
      wholesalers.list.push({
        id: wholesalers.nextId++,
        name, city, phone, token,
        approved: false,
        created: Date.now()
      });
      saveWholesalers();
      return send(res, 200, { ok: true, token, approved: false });
    }

    if (p === "/api/catalog/status" && req.method === "GET") {
      const wsToken = req.headers["x-ws-token"];
      if (!wsToken) return send(res, 401, { error: "no_token" });
      const ws = wholesalers.list.find(w => w.token === wsToken);
      if (!ws) return send(res, 404, { error: "not_found" });
      return send(res, 200, { approved: !!ws.approved, name: ws.name });
    }

    // Админ: список оптовиков
    if (p === "/api/admin/wholesalers" && req.method === "GET") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      return send(res, 200, { wholesalers: wholesalers.list });
    }

    // Админ: одобрить оптовика
    if (p === "/api/admin/wholesaler/approve" && req.method === "POST") {
      if (!isAdmin) return send(res, 403, { error: "admin_only" });
      const b = JSON.parse((await readBody(req, 4096)).toString("utf8") || "{}");
      const ws = wholesalers.list.find(w => w.id === +b.id);
      if (!ws) return send(res, 404, { error: "not_found" });
      ws.approved = true;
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

    if (p.startsWith("/api/")) return send(res, 404, { error: "no_route" });

    /* --- статика приложения --- */
    if (req.method === "GET") {
      let rel = decodeURIComponent(p);
      if (rel === "/" || rel === "") rel = "/index.html";
      if (rel === "/catalog" || rel === "/catalog/") rel = "/catalog.html";
      const file = safeJoin(APP, rel);
      if (!file) { res.writeHead(400); return res.end(); }
      return serveFile(res, file, true);
    }

    send(res, 404, { error: "no_route" });
  } catch (e) {
    if (e && e.message === "too_big") return send(res, 413, { error: "big" });
    try { send(res, 500, { error: "server" }); } catch (_) {}
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("Онлайн Склад сервер на 127.0.0.1:" + PORT + ", данные: " + DATA);
});
