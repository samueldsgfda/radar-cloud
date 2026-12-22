import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

// Basic JSON parse / payload error handler
app.use((err, _req, res, next) => {
  if (err && (err.type === "entity.parse.failed" || err.type === "entity.too.large")) {
    return res.status(400).json({ ok: false, error: err.type });
  }
  return next(err);
});

const PORT = Number(process.env.PORT || 3000);
const AGENT_KEY = String(process.env.AGENT_KEY || "").trim();
const PUBLIC_BASE_URL = normalizeBaseUrl(process.env.PUBLIC_BASE_URL || "");
const FIXED_SHARE_TOKEN = String(process.env.SHARE_TOKEN || "").trim(); // optional: keeps public link stable across redeploys
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const PANEL_HTML = path.join(__dirname, "public", "panel.html");

const DEFAULT_SETTINGS = {
  zoom: 1.0,
  showPlayers: true,
  showNpcs: true,
  showDead: true,
  showVehicles: false,
  showNames: true,
  showDistance: true,
  followYaw: true,
  showGrid: false,
  showLocalSkeleton: true,
  showScan: false,
  showMap: true,
  range: 350,
  mode: "2d",
  shape: "circle",
  sweep: true,
};

function nowMs() { return Date.now(); }

function normalizeBaseUrl(u) {
  let s = String(u || "").trim();
  while (s.endsWith("/") || s.endsWith("\\")) s = s.slice(0, -1);
  return s;
}

function firstCsvToken(s) {
  const v = String(s || "");
  const i = v.indexOf(",");
  return (i >= 0 ? v.slice(0, i) : v).trim();
}

function isPrivateOrLocalHost(hostRaw) {
  let host = String(hostRaw || "").trim().toLowerCase();
  if (host.startsWith("[")) host = host.slice(1);
  if (host.endsWith("]")) host = host.slice(0, -1);
  // strip port (simple hostname:port)
  if (/^[^:]+:\d+$/.test(host)) host = host.replace(/:\d+$/, "");
  if (!host) return true;
  if (host === "localhost" || host === "::1" || host === "0.0.0.0" || host.endsWith(".local")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map((n) => Number(n));
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // tailscale/cgnat
    if (a === 169 && b === 254) return true;
    return true; // raw public IPv4 still not a "fixed domain link" the user asked for
  }
  if (host.includes(":")) return true; // ipv6 literal
  return false;
}

function normalizePublicBaseUrl(raw) {
  const u = normalizeBaseUrl(raw);
  if (!u) return "";
  let parsed;
  try { parsed = new URL(u); } catch { return ""; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (isPrivateOrLocalHost(parsed.host)) return "";
  return normalizeBaseUrl(parsed.origin);
}

function guessBaseUrl(req) {
  const envBase = normalizePublicBaseUrl(PUBLIC_BASE_URL);
  if (envBase) return envBase;
  const xfProto = firstCsvToken(req.headers["x-forwarded-proto"] || "").toLowerCase();
  const proto = xfProto === "https" || xfProto === "http" ? xfProto : (req.protocol || "https");
  const xfHost = firstCsvToken(req.headers["x-forwarded-host"] || "");
  const host = xfHost || String(req.headers.host || "").trim();
  return normalizePublicBaseUrl(`${proto}://${host}`);
}

function randomToken() {
  return crypto.randomBytes(18).toString("hex"); // 36 chars
}

function loadState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        shareEnabled: !!raw.shareEnabled,
        token: (typeof raw.token === "string" && raw.token) ? raw.token : (FIXED_SHARE_TOKEN || randomToken()),
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings && typeof raw.settings === "object" ? raw.settings : {}) },
        lastRadar: raw.lastRadar && typeof raw.lastRadar === "object" ? raw.lastRadar : null,
        lastRadarMs: Number(raw.lastRadarMs || 0) || 0,
        lastPushMs: Number(raw.lastPushMs || 0) || 0,
        accessRequests: Array.isArray(raw.accessRequests) ? raw.accessRequests : [],
      };
    }
  } catch (e) {
    console.error("[state] load failed:", e.message);
  }
  return {
    shareEnabled: false,
    token: FIXED_SHARE_TOKEN || randomToken(),
    settings: { ...DEFAULT_SETTINGS },
    lastRadar: null,
    lastRadarMs: 0,
    lastPushMs: 0,
    accessRequests: [],
  };
}

let state = loadState();
// FIXED_SHARE_TOKEN acts as default only when there is no saved token (fresh deploy).
let saveTimer = null;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const toSave = {
        shareEnabled: state.shareEnabled,
        token: state.token,
        settings: state.settings,
        // Persist last radar too so the page can show last snapshot after restart.
        lastRadar: state.lastRadar,
        lastRadarMs: state.lastRadarMs,
        lastPushMs: state.lastPushMs,
        accessRequests: getAccessRequests(),
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(toSave));
    } catch (e) {
      console.error("[state] save failed:", e.message);
    }
  }, 150);
}

function authAgent(req) {
  if (!AGENT_KEY) return false;
  const auth = String(req.headers.authorization || "");
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const xKey = String(req.headers["x-agent-key"] || "").trim();
  const key = bearer || xKey;
  if (!key) return false;
  try {
    const a = Buffer.from(key);
    const b = Buffer.from(AGENT_KEY);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function requireAgent(req, res, next) {
  if (!AGENT_KEY) {
    return res.status(503).json({ ok: false, error: "server_missing_agent_key" });
  }
  if (!authAgent(req)) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  next();
}

function cleanName(v) {
  let s = String(v || "").trim();
  s = s.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (s.length > 32) s = s.slice(0, 32).trim();
  return s;
}
function makeId(prefix = "r") {
  return prefix + "_" + crypto.randomBytes(8).toString("hex");
}
function getAccessRequests() {
  if (!Array.isArray(state.accessRequests)) state.accessRequests = [];
  const cutoff = nowMs() - 7 * 24 * 60 * 60 * 1000;
  state.accessRequests = state.accessRequests
    .filter(r => r && typeof r === "object" && (Number(r.createdMs) || 0) >= cutoff)
    .slice(-100);
  return state.accessRequests;
}
function findAccessRequest(requestId) {
  const id = String(requestId || "").trim();
  if (!id) return null;
  return getAccessRequests().find(r => r.id === id) || null;
}
function findApprovedAccess(token, accessKey) {
  const t = String(token || "");
  const k = String(accessKey || "").trim();
  if (!t || !k) return null;
  return getAccessRequests().find(r => r && r.token === t && r.accessKey === k && r.status === "approved") || null;
}

function sanitizeSettings(input) {
  const out = { ...DEFAULT_SETTINGS };
  if (!input || typeof input !== "object") return out;
  const b = (k) => { if (typeof input[k] === "boolean") out[k] = input[k]; };
  ["showPlayers","showNpcs","showDead","showVehicles","showNames","showDistance","followYaw","showGrid","showLocalSkeleton","showScan","showMap","sweep"].forEach(b);
  if (Number.isFinite(Number(input.zoom))) out.zoom = Math.max(0.25, Math.min(4.0, Number(input.zoom)));
  if (Number.isFinite(Number(input.range))) out.range = Math.max(50, Math.min(5000, Math.round(Number(input.range))));
  if (typeof input.mode === "string") out.mode = input.mode.toLowerCase() === "3d" ? "3d" : "2d";
  if (typeof input.shape === "string") out.shape = input.shape.toLowerCase() === "square" ? "square" : "circle";
  return out;
}

function buildShareStatus(req) {
  const base = guessBaseUrl(req);
  const hasPublicBase = !!base;
  const token = state.token;
  const sharePath = state.shareEnabled ? `/radar-share?token=${encodeURIComponent(token)}` : "";
  const shareUrl = (state.shareEnabled && hasPublicBase) ? (base + sharePath) : "";
  const pending = getAccessRequests()
    .filter(r => r && r.status === "pending" && r.token === token)
    .sort((a,b)=>(Number(b.createdMs)||0)-(Number(a.createdMs)||0))
    .slice(0, 30)
    .map(r => ({ id: r.id, name: r.name || "", createdMs: Number(r.createdMs)||0 }));
  const approvedCount = getAccessRequests().filter(r => r && r.status === "approved" && r.token === token).length;
  return {
    ok: true,
    enabled: !!state.shareEnabled,
    hasPublicBase,
    token: state.shareEnabled ? token : "",
    sharePath,
    shareUrl,
    localBaseUrl: "",
    baseUrl: PUBLIC_BASE_URL || "",
    requestBaseUrl: base || "",
    port: base ? (base.startsWith("https://") ? 443 : 80) : PORT,
    fixedLink: !!FIXED_SHARE_TOKEN,
    settings: { ...state.settings },
    access: { pending, approvedCount },
  };
}

function buildPublicRadarPayload() {
  const age = state.lastRadarMs ? (nowMs() - state.lastRadarMs) : null;
  const fresh = age !== null && age <= 15000;
  const radar = (state.lastRadar && typeof state.lastRadar === "object") ? state.lastRadar : null;

  if (!state.shareEnabled) {
    return { ok: false, error: "share_disabled", available: false, waiting: true, ts: nowMs(), settings: { ...state.settings } };
  }

  if (!radar || !fresh) {
    return {
      ok: true,
      available: false,
      waiting: true,
      message: "Aguardando dados do agente local (PC com FiveM + app aberto). O site continua online.",
      ts: state.lastRadarMs || nowMs(),
      settings: { ...state.settings },
      local: radar && radar.local ? radar.local : { x: 0, y: 0, z: 0, index: 0, dirX: 0, dirY: 1, dirZ: 0, hasDir: false },
      localSkeleton: radar && radar.localSkeleton ? radar.localSkeleton : { available: false },
      players: Array.isArray(radar?.players) ? radar.players : [],
      vehicles: Array.isArray(radar?.vehicles) ? radar.vehicles : [],
    };
  }

  return {
    ...radar,
    ok: radar.ok !== false,
    available: radar.available !== false,
    ts: state.lastRadarMs,
    settings: { ...state.settings },
  };
}

function sendPanelHtml(res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.sendFile(PANEL_HTML);
}

function sendLandingPage(res) {
  const base = normalizePublicBaseUrl(PUBLIC_BASE_URL) || "";
  const shareHref = (state.shareEnabled && state.token) ? ("/radar-share?token=" + encodeURIComponent(state.token)) : "";
  const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ZeroBypass Radar Cloud</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f0f12;color:#f2f2f5;font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;padding:24px}
    .card{max-width:760px;width:100%;background:#17171b;border:1px solid #2a2a31;border-radius:16px;padding:24px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
    h1{margin:0 0 10px;font-size:24px}
    p{line-height:1.6;color:#d7d7dd}
    code{background:#111114;padding:2px 6px;border-radius:6px;color:#f0d7ff}
    .ok{display:inline-block;padding:6px 10px;border-radius:999px;background:#132418;color:#8de3a2;border:1px solid #234a2f;font-size:13px;margin-bottom:14px}
    .muted{color:#a8a8b2;font-size:14px}
    a{color:#c084fc}
  </style>
</head>
<body>
  <div class="card">
    <div class="ok">Servidor online</div>
    <h1>ZeroBypass Radar Cloud</h1>
    <p>Este site está hospedado e pronto para receber o radar do agente local.</p>
    <p class="muted">Quem for ver o radar compartilhado só precisa informar o nome e aguardar a aprovação do dono.</p>
    ${shareHref ? `<p style="margin:16px 0 6px;"><a href="${shareHref}" style="display:inline-block;padding:11px 16px;border-radius:10px;background:linear-gradient(180deg,#b35cff 0%,#9333ea 100%);color:#fff;text-decoration:none;font-weight:700;">Abrir radar compartilhado</a></p>` : ``}
    <p class="muted">Link direto: <code>/radar-share?token=SEU_TOKEN</code></p>
    <p class="muted">Health check: <a href="/api/health"><code>/api/health</code></a>${base ? `<br>URL pública configurada: <code>${base}</code>` : `<br><b>Atenção:</b> defina <code>PUBLIC_BASE_URL</code> no ambiente para gerar o link fixo corretamente.`}</p>
  </div>
</body>
</html>`;
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.type("html").send(html);
}

// --- Public pages ---
app.get(["/", "/index.html"], (_req, res) => {
  return sendLandingPage(res);
});

app.get(["/radar-share", "/radar/view"], (req, res) => {
  return sendPanelHtml(res);
});

// --- Public API used by the shared radar page ---
app.get("/api/status", (req, res) => {
  res.json({
    ok: true,
    authenticated: false,
    hasSession: false,
    injected: false,
    fivemInitialized: false,
    panelMode: "cloud",
    cloudMode: true,
  });
});

// The panel shell JS polls /api/state on boot. In cloud mode there is no local panel state,
// so return a safe stub that marks cloud mode and avoids 404/boot failure on shared links.
app.get("/api/state", (_req, res) => {
  res.json({
    ok: true,
    authenticated: false,
    injected: false,
    fivemInitialized: false,
    panelMode: "cloud",
    cloudMode: true,
    cloud: {
      ok: true,
      enabled: false,
      running: false,
      online: false,
      hasKey: false,
      cloudUrl: PUBLIC_BASE_URL || "",
      lastPushMs: state.lastPushMs || 0,
      lastSuccessMs: state.lastRadarMs || 0,
      lastHttpStatus: 0,
      lastError: "",
      cloudMode: true,
    }
  });
});

app.get("/api/radar/public", (req, res) => {
  const token = String(req.query.token || "");
  if (!state.shareEnabled || !token || token !== state.token) {
    return res.status(401).json({ ok: false, error: "invalid_token", available: false, waiting: true, ts: nowMs() });
  }
  const accessKey = String(req.query.access || req.query.key || "").trim();
  const approved = findApprovedAccess(token, accessKey);
  if (!approved) {
    return res.status(401).json({ ok: false, error: "access_required", accessRequired: true, available: false, waiting: true, ts: nowMs() });
  }
  res.setHeader("Cache-Control", "no-store");
  return res.json(buildPublicRadarPayload());
});

// Map image for radar background (optional). Place radar_map.jpg/png/webp in cloud/public/.
app.get("/radar-map", (req, res) => {
  const token = String(req.query.token || "");
  if (!state.shareEnabled || !token || token !== state.token) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  const accessKey = String(req.query.access || req.query.key || "").trim();
  if (!findApprovedAccess(token, accessKey)) {
    return res.status(401).json({ ok: false, error: "access_required" });
  }
  const candidates = [
    ["radar_map.jpg", "image/jpeg"],
    ["radar_map.jpeg", "image/jpeg"],
    ["radar_map.png", "image/png"],
    ["radar_map.webp", "image/webp"],
  ];
  for (const [name, mime] of candidates) {
    const p = path.join(__dirname, "public", name);
    if (fs.existsSync(p)) {
      res.setHeader("Content-Type", mime);
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.sendFile(p);
    }
  }
  return res.status(404).type("text/plain; charset=utf-8").send("radar map not found (place cloud/public/radar_map.jpg|png|webp)");
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "zerobypass-cloud-radar", ts: nowMs(), shareEnabled: !!state.shareEnabled, hasAgentKey: !!AGENT_KEY, hasPublicBaseUrl: !!normalizePublicBaseUrl(PUBLIC_BASE_URL), fixedShareToken: !!FIXED_SHARE_TOKEN, lastRadarAgeMs: state.lastRadarMs ? (nowMs() - state.lastRadarMs) : null });
});

// Logo estatica do ZERO BYPASS (arquivo public/logo.png)
app.get("/logo.png", (_req, res) => {
  const logoPath = path.join(__dirname, "public", "logo.png");
  if (!fs.existsSync(logoPath)) {
    return res.status(404).type("text/plain; charset=utf-8").send("logo not found");
  }
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.sendFile(logoPath);
});

// --- Public access request flow (shared radar viewer asks owner for approval) ---
app.post("/api/radar/access/request", (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const token = String(body.token || req.query.token || "").trim();
  const name = cleanName(body.name);
  if (!state.shareEnabled || !token || token !== state.token) {
    return res.status(401).json({ ok: false, error: "invalid_token" });
  }
  if (!name) {
    return res.status(400).json({ ok: false, error: "name_required" });
  }
  const reqs = getAccessRequests();
  const item = {
    id: makeId("acc"),
    token,
    name,
    status: "pending",
    createdMs: nowMs(),
    viewerSecret: crypto.randomBytes(16).toString("hex"),
    accessKey: "",
    resolvedMs: 0,
  };
  reqs.push(item);
  while (reqs.length > 100) reqs.shift();
  state.accessRequests = reqs;
  scheduleSave();
  return res.json({ ok: true, requestId: item.id, viewerSecret: item.viewerSecret, status: item.status });
});

app.get("/api/radar/access/status", (req, res) => {
  const token = String(req.query.token || "").trim();
  const requestId = String(req.query.requestId || "").trim();
  const viewerSecret = String(req.query.viewerSecret || "").trim();
  if (!state.shareEnabled || !token || token !== state.token) {
    return res.status(401).json({ ok: false, error: "invalid_token" });
  }
  const item = findAccessRequest(requestId);
  if (!item || item.token !== token || item.viewerSecret !== viewerSecret) {
    return res.status(404).json({ ok: false, error: "not_found" });
  }
  const out = { ok: true, requestId: item.id, status: item.status, name: item.name || "" };
  if (item.status === "approved" && item.accessKey) out.accessKey = item.accessKey;
  return res.json(out);
});

// --- Agent API (authenticated by AGENT_KEY) ---
app.post("/api/agent/push", requireAgent, (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const radar = body.radar && typeof body.radar === "object" ? body.radar : null;
  if (!radar) {
    return res.status(400).json({ ok: false, error: "missing_radar_object" });
  }
  state.lastRadar = radar;
  state.lastRadarMs = nowMs();
  state.lastPushMs = state.lastRadarMs;
  scheduleSave();
  return res.json({ ok: true, ts: state.lastRadarMs });
});

app.get("/api/agent/share", requireAgent, (req, res) => {
  return res.json(buildShareStatus(req));
});

app.post("/api/agent/share", requireAgent, (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};

  if (typeof body.enabled === "boolean") state.shareEnabled = body.enabled;
  if (body.rotateToken === true) {
    // Rotate link/token (invalidates old shared URL). Works even when a default SHARE_TOKEN is configured.
    state.token = randomToken();
  }
  if (body.settings && typeof body.settings === "object") {
    state.settings = sanitizeSettings({ ...state.settings, ...body.settings });
  }
  // Access request moderation (owner approves/denies viewer by name)
  if (body.accessResolve && typeof body.accessResolve === "object") {
    const rid = String(body.accessResolve.requestId || body.accessResolve.id || "").trim();
    const approve = body.accessResolve.approve === true;
    const deny = body.accessResolve.approve === false || body.accessResolve.deny === true;
    const item = findAccessRequest(rid);
    if (item && item.token === state.token) {
      if (approve) {
        item.status = "approved";
        item.resolvedMs = nowMs();
        if (!item.accessKey) item.accessKey = crypto.randomBytes(18).toString("hex");
      } else if (deny) {
        item.status = "denied";
        item.resolvedMs = nowMs();
        item.accessKey = "";
      }
      scheduleSave();
    }
  }
  // If someone enables sharing but token is missing, make one.
  if (state.shareEnabled && !state.token) state.token = randomToken();

  scheduleSave();
  return res.json(buildShareStatus(req));
});

// Nice error for missing auth on agent endpoints
app.use("/api/agent", (_req, res) => res.status(404).json({ ok: false, error: "not_found" }));

// Fallback
app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ ok: false, error: "not_found" });
  return sendPanelHtml(res);
});

app.listen(PORT, () => {
  console.log(`[cloud-radar] listening on :${PORT}`);
  console.log(`[cloud-radar] PUBLIC_BASE_URL=${PUBLIC_BASE_URL || "(not set - will try request headers)"}`);
  console.log(`[cloud-radar] AGENT_KEY=${AGENT_KEY ? "(set)" : "(MISSING - /api/agent/* will fail)"}`);
});
