const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const crypto = require('node:crypto');
const dotenv = require('dotenv');
const { exec, execFile, spawn } = require('child_process');
const http = require('http');
const express = require('express');
const os = require('os');
const fs = require('fs');
const sharp = require('sharp');
const GIFEncoder = require('gif-encoder-2');
const cloudinary = require('cloudinary').v2;
const { ensureDefaultTemplates } = require('./templates');

let OUTPUT_DIR = null;
let SETTINGS_FILE = null;
let CLOUD_CONFIG_FILE = null;
let CLOUD_SESSIONS_FILE = null;
let cloudConfig = { cloudName: '', apiKey: '', apiSecret: '', hasExplicitCredentials: false, hasUrl: false };
let cloudClientConfigured = false;
const PORT = 3001;
let DIGI_CAM_DIR = null;
const DIGI_WS_BASE = 'http://localhost:5513';
let DIGI_CMD = '';
let DIGI_REMOTE = '';
let DIGI_GUI = '';
let activeDslrProcess = null;
let dslrCaptureLock = Promise.resolve();
let mainWindow = null;
let eventBranding = { title: '', subtitle: '', logoPath: '', cloudLogoUrl: '', cloudLogoSig: '', bgPath: '', bgOverlayOpacity: 0.35 };
const HIGH_QUALITY_JPEG = { quality: 98, chromaSubsampling: '4:4:4' };
const HIGH_QUALITY_RESIZE = { kernel: sharp.kernel.lanczos3 };
const cleanCloudValue = value => String(value || '').trim().replace(/^['"]|['"]$/g, '');
function getCloudErrorDetails(err) {
  const errorMsg = err?.message || err?.error?.message || err?.error || (() => {
    try { return JSON.stringify(err); } catch { return String(err); }
  })();
  const httpCode = err?.http_code || err?.statusCode || err?.error?.http_code || err?.error?.statusCode;
  return {
    message: String(errorMsg || 'Unknown Cloudinary error'),
    httpCode: httpCode || null,
  };
}

function logCloudError(operation, err) {
  const details = getCloudErrorDetails(err);
  const suffix = details.httpCode ? ` (HTTP ${details.httpCode})` : '';
  console.error(`[cloud] ${operation} failed: ${details.message}${suffix}`, err);
  return details;
}

// ─── Express server ───────────────────────────────────────────────────────────
const server = express();
server.use(express.json());

// CORS — allow any origin (phones on LAN, dev tools, etc.)
server.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Remote-Token');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

let remoteAccessPasswordHash = '';
let lockRemoteSettingsTab = false;
const remoteAuthTokens = new Set();

function hashRemotePassword(password) {
  return crypto.createHash('sha256').update(String(password || '')).digest('hex');
}

function verifyRemotePassword(password) {
  if (!remoteAccessPasswordHash) return true;
  const candidate = Buffer.from(hashRemotePassword(password), 'utf8');
  const expected = Buffer.from(remoteAccessPasswordHash, 'utf8');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function extractRemoteToken(req) {
  const headerToken = req.headers['x-remote-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  if (typeof req.query?.token === 'string' && req.query.token.trim()) return req.query.token.trim();
  return '';
}

function requireRemoteAuth(req, res, next) {
  if (!remoteAccessPasswordHash) return next();
  const token = extractRemoteToken(req);
  if (token && remoteAuthTokens.has(token)) return next();
  return res.status(401).json({ error: 'Remote password required', authRequired: true });
}

function getRemoteHtmlPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'public', 'remote.html'),
    path.join(__dirname, 'public', 'remote.html'),
    path.join(__dirname, '../public', 'remote.html'),
    path.join(__dirname, '../../src/public', 'remote.html'),
    path.join(process.cwd(), 'src', 'public', 'remote.html'),
    path.join(process.cwd(), 'public', 'remote.html'),
    path.join(app.getAppPath(), 'src', 'public', 'remote.html'),
    path.join(app.getAppPath(), 'public', 'remote.html'),
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

// ── /remote — mobile remote shutter web control ─────────────────────────────
server.get('/remote', (req, res) => {
  const htmlPath = getRemoteHtmlPath();
  if (htmlPath) {
    return res.sendFile(htmlPath);
  }
  return res.status(404).send('Remote control page not found.');
});

// ── /api/remote-auth-status & /api/remote-auth ─────────────────────────────
server.get('/api/remote-auth-status', (req, res) => {
  const token = extractRemoteToken(req);
  res.json({
    required: Boolean(remoteAccessPasswordHash),
    authenticated: !remoteAccessPasswordHash || Boolean(token && remoteAuthTokens.has(token)),
  });
});

server.post('/api/remote-auth', (req, res) => {
  const password = String(req.body?.password ?? '');
  if (!remoteAccessPasswordHash) {
    return res.json({ success: true, token: '' });
  }
  if (!verifyRemotePassword(password)) {
    return res.status(401).json({ success: false, error: 'Incorrect password.' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  remoteAuthTokens.add(token);
  return res.json({ success: true, token });
});

// ── /api/trigger-shutter — mobile remote capture trigger ────────────────────
server.post('/api/trigger-shutter', requireRemoteAuth, (req, res) => {
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('remote-trigger-capture');
    res.json({ success: true, message: 'Shutter triggered' });
  } else {
    res.status(500).json({ error: 'Booth window not ready' });
  }
});

let remoteTemplatesList = [];
let remoteSelectedTemplateId = null;
let remoteCurrentStep = 'TEMPLATE_SELECTION';

// ── /api/ping — remote control connection health check ──────────────────────
server.get('/api/ping', (req, res) => {
  res.json({
    success: true,
    booth: 'BorderLens',
    ready: Boolean(mainWindow && mainWindow.webContents),
    authRequired: Boolean(remoteAccessPasswordHash),
    step: remoteCurrentStep,
    mode: remoteCurrentStep === 'LIVE_VIEW' ? 'capture' : 'select',
    selectedTemplateId: remoteSelectedTemplateId,
  });
});

// ── /api/booth-status — get current booth step & selection ──────────────────
server.get('/api/booth-status', requireRemoteAuth, (req, res) => {
  res.json({
    step: remoteCurrentStep,
    selectedTemplateId: remoteSelectedTemplateId,
    mode: remoteCurrentStep === 'LIVE_VIEW' ? 'capture' : 'select',
  });
});

// ── /api/proceed-to-camera — advance booth from templates to camera ─────────
server.post('/api/proceed-to-camera', requireRemoteAuth, (req, res) => {
  remoteCurrentStep = 'LIVE_VIEW';
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('remote-proceed-to-camera');
    res.json({ success: true, message: 'Proceeding to camera' });
  } else {
    res.status(500).json({ error: 'Booth window not ready' });
  }
});

// ── /api/templates — get active templates for mobile remote ──────────────────
server.get('/api/templates', requireRemoteAuth, (req, res) => {
  const token = extractRemoteToken(req);
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';
  const list = remoteTemplatesList || [];
  const formatted = list.map(t => ({
    id: t.id,
    name: t.name || 'Template',
    layoutMode: t.layoutMode || t.orientation || 'portrait',
    isCustom: Boolean(t.isCustom),
    isSelected: t.id === remoteSelectedTemplateId,
    thumbnail: `/api/template-thumb/${t.id}${tokenQuery}`,
  }));
  res.json(formatted);
});

// ── /api/template-thumb/:id — serve thumbnail PNG for mobile remote ─────────
server.get('/api/template-thumb/:id', requireRemoteAuth, async (req, res) => {
  const { id } = req.params;
  const target = (remoteTemplatesList || []).find(t => t.id === id);
  let filePath = target?.overlayPngPath;

  if (!filePath || !fs.existsSync(filePath)) {
    const candidates = [
      path.join(OUTPUT_DIR || '', 'templates', `template_${id}.png`),
      path.join('D:\\photobooth_output', 'templates', `template_${id}.png`),
    ];
    filePath = candidates.find(p => fs.existsSync(p)) || null;
  }

  if (filePath && fs.existsSync(filePath)) {
    try {
      const buffer = await sharp(filePath)
        .resize(240, null, { withoutEnlargement: true, ...HIGH_QUALITY_RESIZE })
        .png()
        .toBuffer();
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.send(buffer);
    } catch (err) {
      console.warn('[thumb] Failed to generate remote template thumbnail:', id, err.message);
    }
  }

  res.status(404).send('Thumbnail not found');
});

// ── /api/select-template — mobile remote selects a template ─────────────────
server.post('/api/select-template', requireRemoteAuth, (req, res) => {
  const { templateId } = req.body || {};
  if (!templateId) return res.status(400).json({ error: 'Missing templateId' });

  remoteSelectedTemplateId = templateId;
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('remote-select-template', templateId);
    res.json({ success: true, selectedTemplateId: templateId });
  } else {
    res.status(500).json({ error: 'Booth window not ready' });
  }
});

// ── Remote Shutter & Template IPC Handlers ──────────────────────────────────
try { ipcMain.removeHandler('get-remote-control-url'); } catch (_) {}
ipcMain.handle('get-remote-control-url', () => {
  const ip = getLocalIPv4Address();
  return `http://${ip}:${PORT}/remote`;
});

try { ipcMain.removeHandler('get-remote-control-urls'); } catch (_) {}
ipcMain.handle('get-remote-control-urls', () => {
  const candidates = getLocalIPv4Candidates();
  const primaryIp = candidates[0]?.address || '127.0.0.1';
  return {
    primaryUrl: `http://${primaryIp}:${PORT}/remote`,
    urls: candidates.map(c => ({
      name: c.name,
      ip: c.address,
      url: `http://${c.address}:${PORT}/remote`,
    })),
  };
});

try { ipcMain.removeHandler('get-remote-security'); } catch (_) {}
ipcMain.handle('get-remote-security', () => ({
  hasPassword: Boolean(remoteAccessPasswordHash),
  lockSettingsTab: Boolean(remoteAccessPasswordHash && lockRemoteSettingsTab),
}));

try { ipcMain.removeHandler('set-remote-security'); } catch (_) {}
ipcMain.handle('set-remote-security', (event, { password, lockSettingsTab } = {}) => {
  if (password !== undefined) {
    const trimmed = String(password || '').trim();
    if (trimmed) {
      remoteAccessPasswordHash = hashRemotePassword(trimmed);
    } else {
      remoteAccessPasswordHash = '';
      lockRemoteSettingsTab = false;
    }
    remoteAuthTokens.clear();
  }
  if (lockSettingsTab !== undefined) {
    lockRemoteSettingsTab = Boolean(remoteAccessPasswordHash && lockSettingsTab);
  }
  saveSettings();
  return {
    hasPassword: Boolean(remoteAccessPasswordHash),
    lockSettingsTab: Boolean(remoteAccessPasswordHash && lockRemoteSettingsTab),
  };
});

try { ipcMain.removeHandler('verify-remote-security-password'); } catch (_) {}
ipcMain.handle('verify-remote-security-password', (event, password) => ({
  ok: verifyRemotePassword(password),
}));

try { ipcMain.removeHandler('sync-templates-to-remote'); } catch (_) {}
ipcMain.handle('sync-templates-to-remote', (event, templates = [], selectedId = null, step = null) => {
  if (Array.isArray(templates) && templates.length > 0) {
    remoteTemplatesList = templates;
  }
  if (selectedId !== undefined) {
    remoteSelectedTemplateId = selectedId;
  }
  if (step) {
    remoteCurrentStep = step;
  }
  return { success: true };
});

// ── /share/:sessionId  — mobile download portal ──────────────────────────────
server.get('/share/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  const ip = getLocalIPv4Address();
  const base = `http://${ip}:${PORT}`;

  // Collect files for this session
  let files;
  try { files = fs.readdirSync(OUTPUT_DIR); } catch { return res.status(500).send('Server error'); }

  const stripFile = `strip_${sessionId}.jpg`;
  const stripPath = path.join(OUTPUT_DIR, stripFile);
  const stripExists = fs.existsSync(stripPath);
  const loopFile = `loop_${sessionId}.gif`;
  const loopExists = fs.existsSync(path.join(OUTPUT_DIR, loopFile));
  const reelFile = findReelFilename(sessionId, files);

  const rawFiles = getRawFilesForSession(sessionId, stripPath);

  if (!stripExists && rawFiles.length === 0) return res.status(404).send('Session not found');

  const shotCards = rawFiles.map((f, i) => `
    <div class="card">
      <img src="${base}/photos/${f}" alt="Shot ${i + 1}" loading="lazy">
      <p class="label">Shot ${i + 1}</p>
      <a class="dl-btn secondary" href="${base}/download/${f}">⬇ Download</a>
    </div>`).join('');

  const headerBrandHtml = `
    ${eventBranding.logoPath && fs.existsSync(eventBranding.logoPath)
      ? `<img src="${base}/brand-logo.png?t=${encodeURIComponent(eventBranding.cloudLogoSig || '1')}" alt="${escapeHtml(eventBranding.title || 'Event Logo')}" style="max-height:60px;max-width:240px;object-fit:contain;margin:0 auto 0.65rem;display:block;">`
      : ''}
    <h1>${escapeHtml(eventBranding.title || '📸 Your PhotoBooth Strip')}</h1>
    <p>${escapeHtml(eventBranding.subtitle || 'Tap a button to save your photos')}</p>
  `;

  const hasCustomBg = Boolean(eventBranding.bgPath && fs.existsSync(eventBranding.bgPath));
  const bgStyleCss = hasCustomBg
    ? `background: linear-gradient(rgba(246,247,251,0.82), rgba(246,247,251,0.86)), url('${base}/brand-bg.jpg?t=${encodeURIComponent(eventBranding.cloudLogoSig || '1')}') center/cover fixed no-repeat;`
    : 'background: #F6F7FB;';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(eventBranding.title || 'Your PhotoBooth Strip')}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      ${bgStyleCss} color: #181A20;
      min-height: 100vh; padding: 1.5rem 1rem 3rem;
    }
    header { text-align: center; padding: 1.5rem 0 2rem; }
    header h1 { font-size: 1.6rem; font-weight: 800;
      background: linear-gradient(135deg, #6C63FF, #9B8CFF);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    header p { color: #687082; font-size: 0.9rem; margin-top: 0.4rem; }
    .section { max-width: 480px; margin: 0 auto 2.5rem; }
    .section h2 { font-size: 0.75rem; font-weight: 700; text-transform: uppercase;
      letter-spacing: 1px; color: #687082; margin-bottom: 1rem; }
    .strip-wrap { border-radius: 16px; overflow: hidden;
      box-shadow: 0 12px 32px rgba(24,26,32,0.12); margin-bottom: 1rem; }
    .strip-wrap img { width: 100%; display: block; }
    .dl-btn {
      display: block; width: 100%; padding: 0.85rem; border-radius: 12px;
      text-align: center; font-weight: 700; font-size: 1rem;
      text-decoration: none; transition: opacity 0.15s;
    }
    .dl-btn:active { opacity: 0.8; }
    .dl-btn.primary {
      background: linear-gradient(135deg, #6C63FF, #574FEB);
      color: #fff; box-shadow: 0 6px 20px rgba(236,72,153,0.4);
    }
    .dl-btn.secondary {
      background: #EEF0F6; color: #181A20;
      border: 1px solid #E4E7F0;
      font-size: 0.85rem; padding: 0.6rem; margin-top: 0.5rem;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 1rem; }
    .card { background: #FFFFFF; border-radius: 12px;
      overflow: hidden; border: 1px solid #E4E7F0; }
    .card img { width: 100%; aspect-ratio: 4/3; object-fit: cover; display: block; }
    .card .label { font-size: 0.75rem; color: #687082;
      text-align: center; padding: 0.35rem 0; }
    footer { text-align: center; color: #334155; font-size: 0.75rem; margin-top: 3rem; }
  </style>
</head>
<body>
  <header>
    ${headerBrandHtml}
  </header>

  ${stripExists ? `
  <div class="section">
    <h2>Final Strip</h2>
    <div class="strip-wrap">
      <img src="${base}/photos/${stripFile}" alt="Final strip">
    </div>
    <a class="dl-btn primary" href="${base}/download/${stripFile}">⬇ Download Strip</a>
  </div>` : ''}

  ${loopExists ? `
  <div class="section">
    <h2>Boomerang</h2>
    <div class="strip-wrap">
      <img src="${base}/photos/${loopFile}" alt="Animated boomerang">
    </div>
    <a class="dl-btn primary" href="${base}/download/${loopFile}">⬇ Download Boomerang</a>
  </div>` : ''}

  ${reelFile ? `
  <div class="section">
    <h2>9:16 Vertical Reel</h2>
    <div class="strip-wrap">
      <video src="${base}/photos/${reelFile}" controls autoplay loop muted playsinline style="width:100%;aspect-ratio:9/16;object-fit:cover;display:block;background:#0d0d12;"></video>
    </div>
    <a class="dl-btn primary" href="${base}/download/${reelFile}">⬇ Download Vertical Reel</a>
  </div>` : ''}

  ${rawFiles.length > 0 ? `
  <div class="section">
    <h2>Individual Shots (${rawFiles.length})</h2>
    <div class="grid">${shotCards}</div>
  </div>` : ''}

  <footer>Powered by ${escapeHtml(eventBranding.title || 'BorderLens')}</footer>
</body>
</html>`;
  res.type('html').send(html);
});

// ── /brand-logo.png — custom event PNG logo for local share page ─────────────
server.get('/brand-logo.png', (req, res) => {
  if (!eventBranding.logoPath || !fs.existsSync(eventBranding.logoPath)) {
    return res.status(404).end();
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(eventBranding.logoPath);
});

server.get('/brand-bg.jpg', (req, res) => {
  if (!eventBranding.bgPath || !fs.existsSync(eventBranding.bgPath)) {
    return res.status(404).end();
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(eventBranding.bgPath);
});

// ── /dslr-liveview.jpg — CORS-enabled proxy for DSLR Live View & burst capture ─
server.get('/dslr-liveview.jpg', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  const targetUrl = `${DIGI_WS_BASE}/liveview.jpg`;
  const upstreamReq = http.get(targetUrl, { timeout: 1200 }, (upstream) => {
    if (upstream.statusCode >= 400) {
      res.status(upstream.statusCode).end();
      upstream.resume();
      return;
    }
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'image/jpeg');
    upstream.pipe(res);
  });
  upstreamReq.on('timeout', () => {
    upstreamReq.destroy();
    if (!res.headersSent) res.status(504).end();
  });
  upstreamReq.on('error', () => {
    if (!res.headersSent) res.status(503).end();
  });
});

// ── /download/:filename — force-download any output file ─────────────────────
server.get('/download/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(OUTPUT_DIR, safeName);
  if (!fs.existsSync(filePath)) return res.status(404).send('Not found');
  res.download(filePath, safeName);
});

function startServer() {
  server.use('/photos', (req, res, next) => express.static(OUTPUT_DIR)(req, res, next));
  server.listen(PORT, '0.0.0.0', () => console.log(`Express listening on 0.0.0.0:${PORT}`));
}

function configurePaths() {
  const preferred = 'D:\\photobooth_output';
  SETTINGS_FILE = path.join(app.getPath('userData'), 'config.json');
  CLOUD_CONFIG_FILE = path.join(app.getPath('userData'), 'cloud-config.json');
  CLOUD_SESSIONS_FILE = path.join(app.getPath('userData'), 'cloud-sessions.json');
  loadCloudEnvironment();
  configureCloudinary();
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  remoteAccessPasswordHash = typeof saved.remotePasswordHash === 'string' ? saved.remotePasswordHash : '';
  lockRemoteSettingsTab = Boolean(remoteAccessPasswordHash && saved.lockRemoteSettingsTab);
  const savedLogoPath = typeof saved.brandLogoPath === 'string' ? saved.brandLogoPath : '';
  const savedBgPath = typeof saved.brandBgPath === 'string' ? saved.brandBgPath : '';
  eventBranding = {
    title: typeof saved.brandTitle === 'string' ? saved.brandTitle : '',
    subtitle: typeof saved.brandSubtitle === 'string' ? saved.brandSubtitle : '',
    logoPath: savedLogoPath && fs.existsSync(savedLogoPath) ? savedLogoPath : '',
    cloudLogoUrl: typeof saved.brandCloudUrl === 'string' ? saved.brandCloudUrl : '',
    cloudLogoSig: typeof saved.brandCloudSig === 'string' ? saved.brandCloudSig : '',
    bgPath: savedBgPath && fs.existsSync(savedBgPath) ? savedBgPath : '',
    bgOverlayOpacity: Number.isFinite(Number(saved.brandBgOverlayOpacity))
      ? Math.max(0, Math.min(0.9, Number(saved.brandBgOverlayOpacity)))
      : 0.35,
  };
  const defaultOutput = fs.existsSync('D:\\') ? preferred : path.join(app.getPath('pictures'), 'PhotoBooth_Output');
  OUTPUT_DIR = saved.outputDir || defaultOutput;
  const candidates = [
    saved.digiCamControlPath,
    'D:\\Program Files\\digiCamControl',
    'C:\\Program Files (x86)\\digiCamControl',
    'C:\\Program Files\\digiCamControl',
  ].filter(Boolean);
  DIGI_CAM_DIR = candidates
    .find(dir => fs.existsSync(path.join(dir, 'CameraControlCmd.exe'))
      && fs.existsSync(path.join(dir, 'CameraControlRemoteCmd.exe'))) || null;
  updateDigiCommands();
  try {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.accessSync(OUTPUT_DIR, fs.constants.R_OK | fs.constants.W_OK);
  } catch (err) {
    console.warn('[settings] Output directory unavailable, using Pictures folder:', err.message);
    OUTPUT_DIR = path.join(app.getPath('pictures'), 'PhotoBooth_Output');
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

}

function loadCloudEnvironment() {
  // 1. First check if user saved cloud credentials via the in-app Settings UI
  if (CLOUD_CONFIG_FILE && fs.existsSync(CLOUD_CONFIG_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(CLOUD_CONFIG_FILE, 'utf8'));
      if (saved && (saved.cloudName || saved.apiKey || saved.apiSecret)) {
        cloudConfig = {
          cloudName: cleanCloudValue(saved.cloudName),
          apiKey: cleanCloudValue(saved.apiKey),
          apiSecret: cleanCloudValue(saved.apiSecret),
          viewerUrl: cleanCloudValue(saved.viewerUrl) || 'https://froshitech.github.io/BorderLens/viewer.html',
          hasExplicitCredentials: Boolean(saved.cloudName && saved.apiKey && saved.apiSecret),
          hasUrl: false,
        };
        return;
      }
    } catch (err) {
      console.warn('[cloud] Failed to read cloud-config.json:', err.message);
    }
  }

  // 2. Fallback to local .env file (for development or portable deployment)
  const envPaths = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '../../.env'),
    path.resolve(app.getAppPath(), '.env'),
    path.resolve(path.dirname(process.execPath), '.env'),
    path.resolve(app.getPath('userData'), '.env'),
  ];
  const envPath = envPaths.find(candidate => fs.existsSync(candidate));
  if (envPath) {
    dotenv.config({ path: envPath, override: true });
    const env = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    console.log('[cloud] Loaded .env from:', envPath);
    cloudConfig = {
      cloudName: cleanCloudValue(env.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME),
      apiKey: cleanCloudValue(env.CLOUDINARY_API_KEY || process.env.CLOUDINARY_API_KEY),
      apiSecret: cleanCloudValue(env.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_API_SECRET),
      viewerUrl: cleanCloudValue(env.CLOUDINARY_VIEWER_URL || process.env.CLOUDINARY_VIEWER_URL) || 'https://froshitech.github.io/BorderLens/viewer.html',
      hasExplicitCredentials: Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET),
      hasUrl: Boolean(env.CLOUDINARY_URL || process.env.CLOUDINARY_URL),
    };
  } else {
    cloudConfig = {
      cloudName: cleanCloudValue(process.env.CLOUDINARY_CLOUD_NAME),
      apiKey: cleanCloudValue(process.env.CLOUDINARY_API_KEY),
      apiSecret: cleanCloudValue(process.env.CLOUDINARY_API_SECRET),
      viewerUrl: cleanCloudValue(process.env.CLOUDINARY_VIEWER_URL) || 'https://froshitech.github.io/BorderLens/viewer.html',
      hasExplicitCredentials: Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET),
      hasUrl: Boolean(process.env.CLOUDINARY_URL),
    };
    console.warn('[cloud] no local cloud credentials found');
  }
}

function configureCloudinary() {
  if (cloudConfig.hasUrl && !cloudConfig.hasExplicitCredentials) {
    cloudinary.config();
    cloudClientConfigured = true;
    return true;
  }
  if (!cloudConfig.cloudName || !cloudConfig.apiKey || !cloudConfig.apiSecret) {
    cloudClientConfigured = false;
    return false;
  }
  cloudinary.config({
    cloud_name: cloudConfig.cloudName,
    api_key: cloudConfig.apiKey,
    api_secret: cloudConfig.apiSecret,
    secure: true,
  });
  cloudClientConfigured = true;
  return true;
}

function getCloudSessions() {
  try { return JSON.parse(fs.readFileSync(CLOUD_SESSIONS_FILE, 'utf8')); } catch { return {}; }
}

function saveCloudSession(sessionId, cloudSession) {
  const sessions = getCloudSessions();
  sessions[sessionId] = { ...cloudSession, updatedAt: new Date().toISOString() };
  fs.writeFileSync(CLOUD_SESSIONS_FILE, JSON.stringify(sessions, null, 2), { mode: 0o600 });
}

function getCloudAttachmentUrl(url) {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('res.cloudinary.com') && parsed.pathname.includes('/upload/')) {
      parsed.pathname = parsed.pathname.replace('/upload/', '/upload/fl_attachment/');
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getBrandLogoDataUrl() {
  try {
    if (!eventBranding.logoPath || !fs.existsSync(eventBranding.logoPath)) return '';
    return `data:image/png;base64,${fs.readFileSync(eventBranding.logoPath).toString('base64')}`;
  } catch {
    return '';
  }
}

function getBrandBgDataUrl() {
  try {
    if (!eventBranding.bgPath || !fs.existsSync(eventBranding.bgPath)) return '';
    return `data:image/jpeg;base64,${fs.readFileSync(eventBranding.bgPath).toString('base64')}`;
  } catch {
    return '';
  }
}

function getPublicBranding() {
  return {
    title: eventBranding.title || '',
    subtitle: eventBranding.subtitle || '',
    logoDataUrl: getBrandLogoDataUrl(),
    bgDataUrl: getBrandBgDataUrl(),
    bgOverlayOpacity: eventBranding.bgOverlayOpacity ?? 0.35,
  };
}

function appendBrandingParams(baseUrl, cloudName = '') {
  const params = [];
  if (eventBranding.title) {
    params.push(`bt=${encodeURIComponent(eventBranding.title.slice(0, 80))}`);
  }
  if (eventBranding.logoPath && fs.existsSync(eventBranding.logoPath) && eventBranding.cloudLogoUrl) {
    const logoM = cloudName
      ? String(eventBranding.cloudLogoUrl).match(new RegExp(`^https://res\\.cloudinary\\.com/${cloudName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/image/upload/v(\\d+)/photobooth/_brand/logo\\.png$`, 'i'))
      : null;
    params.push(logoM ? `bl=${logoM[1]}` : `bl=${encodeURIComponent(eventBranding.cloudLogoUrl)}`);
  }
  if (params.length === 0) return baseUrl;
  return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${params.join('&')}`;
}

function buildCloudViewerUrl({ stripUrl, rawUrls, boomerangUrl, reelUrl }) {
  const viewer = (cloudConfig.viewerUrl || '').trim();
  if (!viewer) {
    return getCloudAttachmentUrl(stripUrl);
  }
  const separator = viewer.includes('?') ? '&' : '?';

  const stripMatch = String(stripUrl || '').match(
    /^https:\/\/res\.cloudinary\.com\/([^/]+)\/image\/upload\/v(\d+)\/photobooth\/([^/]+)\/strip_\3\.jpg$/i
  );
  if (stripMatch) {
    const [, cloud, stripVer, sess] = stripMatch;
    const prefixImg = `https://res.cloudinary.com/${cloud}/image/upload/`;
    const prefixVid = `https://res.cloudinary.com/${cloud}/video/upload/`;
    const folder = `/photobooth/${sess}/`;

    let canCompactAll = true;
    const rawTokens = (Array.isArray(rawUrls) ? rawUrls : []).map((u) => {
      const str = String(u || '');
      if (str.startsWith(prefixImg) && str.includes(folder)) {
        const rest = str.slice(prefixImg.length);
        const shortM = rest.match(new RegExp(`^v(\\d+)/photobooth/${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/raw_(webcam|dslr)_${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d+)\\.jpg$`, 'i'));
        if (shortM) {
          return `${shortM[2].toLowerCase() === 'webcam' ? 'w' : 'd'}${shortM[1]}_${shortM[3]}`;
        }
        const genM = rest.match(new RegExp(`^v(\\d+)/photobooth/${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)$`));
        if (genM) {
          return `f${genM[1]}/${genM[2]}`;
        }
      }
      canCompactAll = false;
      return str;
    });

    let gfToken = '';
    if (boomerangUrl) {
      const gfM = String(boomerangUrl).match(
        new RegExp(`^${prefixImg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}v(\\d+)/photobooth/${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/loop_${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.gif$`, 'i')
      );
      if (gfM) gfToken = gfM[1];
      else canCompactAll = false;
    }

    let rlToken = '';
    if (reelUrl) {
      const rlM = String(reelUrl).match(
        new RegExp(`^${prefixVid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}v(\\d+)/photobooth/${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/reel_${sess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(mp4|webm)$`, 'i')
      );
      if (rlM) rlToken = `${rlM[1]}.${rlM[2].toLowerCase()}`;
      else canCompactAll = false;
    }

    if (canCompactAll) {
      const parts = [
        `c=${encodeURIComponent(cloud)}`,
        `p=${encodeURIComponent(sess)}`,
        `st=${stripVer}`,
      ];
      if (gfToken) parts.push(`gf=${gfToken}`);
      if (rlToken) parts.push(`rl=${rlToken}`);
      if (rawTokens.length) parts.push(`r=${rawTokens.join(',')}`);
      return appendBrandingParams(`${viewer}${separator}${parts.join('&')}`, cloud);
    }
  }

  return appendBrandingParams(`${viewer}${separator}strip=${encodeURIComponent(stripUrl)}&raws=${encodeURIComponent(JSON.stringify(rawUrls))}&gif=${encodeURIComponent(boomerangUrl || '')}&reel=${encodeURIComponent(reelUrl || '')}`);
}

function findReelFilename(sessionId, files = null) {
  if (!OUTPUT_DIR || !sessionId) return null;
  let list = files;
  if (!list) {
    try { list = fs.readdirSync(OUTPUT_DIR); } catch { return null; }
  }
  const mp4 = `reel_${sessionId}.mp4`;
  if (list.includes(mp4)) return mp4;
  const webm = `reel_${sessionId}.webm`;
  if (list.includes(webm)) return webm;
  return null;
}

function getRawFilesForSession(sessionId, stripPath = null) {
  if (!OUTPUT_DIR || !fs.existsSync(OUTPUT_DIR)) return [];
  let files;
  try { files = fs.readdirSync(OUTPUT_DIR); } catch { return []; }

  // Strategy 1: exact session ID match in filename
  const matching = files
    .filter(f => /^raw_(dslr|webcam)_/.test(f) && f.includes(sessionId) && f.endsWith('.jpg'))
    .sort();
  if (matching.length > 0) return matching;

  // Strategy 2: Proximity match relative to strip mtime
  const targetStripPath = stripPath || path.join(OUTPUT_DIR, `strip_${sessionId}.jpg`);
  if (!fs.existsSync(targetStripPath)) return [];
  const stripTime = fs.statSync(targetStripPath).mtimeMs;

  const candidateRaws = files
    .filter(f => /^raw_(dslr|webcam)_/.test(f) && f.endsWith('.jpg'))
    .map(f => {
      try {
        const stat = fs.statSync(path.join(OUTPUT_DIR, f));
        return { filename: f, mtime: stat.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(item => item && item.mtime <= stripTime + 2000 && item.mtime >= stripTime - 300_000);

  if (candidateRaws.length === 0) return [];

  // Group candidate raws by their session timestamp embedded in filename
  const groups = {};
  for (const item of candidateRaws) {
    const m = item.filename.match(/^raw_(?:dslr|webcam)_(.+?)_\d+\.jpg$/);
    const key = m ? m[1] : item.filename;
    if (!groups[key]) groups[key] = [];
    groups[key].push(item);
  }

  let bestGroup = null;
  let minDiff = Infinity;
  for (const group of Object.values(groups)) {
    const maxMtime = Math.max(...group.map(g => g.mtime));
    const diff = stripTime - maxMtime;
    if (diff >= -2000 && diff < minDiff) {
      minDiff = diff;
      bestGroup = group;
    }
  }

  if (bestGroup && bestGroup.length > 0) {
    return bestGroup.map(g => g.filename).sort();
  }

  return candidateRaws
    .filter(item => item.mtime <= stripTime + 2000 && item.mtime >= stripTime - 60_000)
    .map(item => item.filename)
    .sort();
}

function hasCloudAssetCache(session, expectedRawCount = 0, expectReel = false) {
  if (!session || !session.stripUrl || !Array.isArray(session.rawUrls)) return false;
  if (!Object.prototype.hasOwnProperty.call(session, 'boomerangUrl')) return false;
  if (expectReel && !session.reelUrl) return false;
  if (expectedRawCount > 0 && session.rawUrls.length === 0) return false;
  return true;
}

function getCloudinaryClient() {
  if (!cloudClientConfigured && !configureCloudinary()) throw new Error('Cloudinary is not configured. Add CLOUDINARY_* values to the local .env file.');
  return cloudinary;
}

async function cleanupExpiredCloudSessions() {
  try {
    const client = getCloudinaryClient();
    const cutoffDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const result = await client.search
      .expression(`tags=photobooth_session AND created_at<${cutoffDate}`)
      .max_results(100)
      .execute();
    const resources = result.resources || [];
    const byType = resources.reduce((groups, resource) => {
      const type = resource.resource_type || 'image';
      if (!groups[type]) groups[type] = [];
      groups[type].push(resource.public_id);
      return groups;
    }, {});
    for (const [resourceType, publicIds] of Object.entries(byType)) {
      if (resourceType === 'image' || resourceType === 'video') {
        await client.api.delete_resources(publicIds, { resource_type: resourceType });
      }
    }
    return { deleted: resources.length };
  } catch (err) {
    const details = logCloudError('expired-session cleanup', err);
    throw Object.assign(new Error(details.message), { httpCode: details.httpCode });
  }
}

async function uploadCloudResource(filePath, sessionId) {
  if (!fs.existsSync(filePath)) throw new Error(`Cloud upload file not found: ${filePath}`);
  const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safePublicId = path.basename(filePath, path.extname(filePath))
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  try {
    return await getCloudinaryClient().uploader.upload(filePath, {
    folder: `photobooth/${safeSessionId}`,
    public_id: safePublicId,
    resource_type: 'auto',
    tags: ['photobooth_session', safeSessionId],
    overwrite: true,
    invalidate: true,
    });
  } catch (err) {
    const details = logCloudError('Cloudinary upload', err);
    throw Object.assign(new Error(details.message), { httpCode: details.httpCode });
  }
}

function saveSettings() {
  try {
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
      ...existing,
      outputDir: OUTPUT_DIR,
      digiCamControlPath: DIGI_CAM_DIR,
      remotePasswordHash: remoteAccessPasswordHash,
      lockRemoteSettingsTab: Boolean(remoteAccessPasswordHash && lockRemoteSettingsTab),
      brandTitle: eventBranding.title || '',
      brandSubtitle: eventBranding.subtitle || '',
      brandLogoPath: eventBranding.logoPath || '',
      brandCloudUrl: eventBranding.cloudLogoUrl || '',
      brandCloudSig: eventBranding.cloudLogoSig || '',
      brandBgPath: eventBranding.bgPath || '',
      brandBgOverlayOpacity: eventBranding.bgOverlayOpacity ?? 0.35,
    }, null, 2));
  } catch (err) {
    console.warn('[settings] Could not save settings:', err.message);
  }
}

function updateDigiCommands() {
  DIGI_CMD = DIGI_CAM_DIR ? path.join(DIGI_CAM_DIR, 'CameraControlCmd.exe') : '';
  DIGI_REMOTE = DIGI_CAM_DIR ? path.join(DIGI_CAM_DIR, 'CameraControlRemoteCmd.exe') : '';
  DIGI_GUI = DIGI_CAM_DIR ? path.join(DIGI_CAM_DIR, 'CameraControl.exe') : '';
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
const VIRTUAL_IFACE_RE = /vethernet|hyper-v|virtualbox|vmware|wsl|docker|zerotier|tailscale|wireguard|openvpn|nord|hamachi|bluetooth|loopback|pseudo/i;

function isPrivateLanIPv4(ip) {
  return /^192\.168\./.test(ip)
    || /^10\./.test(ip)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function scoreNetworkInterface(name, address) {
  if (!address || address.startsWith('169.254.')) return -1000;
  let score = 0;
  if (!VIRTUAL_IFACE_RE.test(name)) score += 100;
  if (/wi-?fi|wlan|wireless/i.test(name)) score += 50;
  else if (/ethernet|lan/i.test(name)) score += 30;
  if (/^192\.168\./.test(address)) score += 20;
  else if (isPrivateLanIPv4(address)) score += 10;
  return score;
}

function getLocalIPv4Candidates() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      const isIPv4 = iface.family === 'IPv4' || iface.family === 4;
      if (!isIPv4 || iface.internal) continue;
      if (iface.address.startsWith('169.254.')) continue;
      list.push({
        name,
        address: iface.address,
        score: scoreNetworkInterface(name, iface.address),
      });
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function getLocalIPv4Address() {
  const candidates = getLocalIPv4Candidates();
  return candidates[0]?.address || '127.0.0.1';
}

// Generates URLs for a given filename
function urls(filename) {
  const ip = getLocalIPv4Address();
  // timestamp is the part after 'strip_' and before '.jpg'
  const ts = filename.replace(/^strip_/, '').replace(/\.jpg$/, '');
  return {
    photoUrl:  `http://localhost:${PORT}/photos/${filename}`,
    httpUrl:   `http://${ip}:${PORT}/photos/${filename}`,
    shareUrl:  `http://${ip}:${PORT}/share/${ts}`,
    thumbUrl:  `http://localhost:${PORT}/photos/thumb_${ts}.jpg`,
  };
}

// Apply a filter to a sharp pipeline before .toBuffer()
function applyFilter(pipeline, filterType) {
  switch (filterType) {
    case 'bw':
      return pipeline.grayscale().linear(1.18, -15);
    case 'bright':
      return pipeline.modulate({ brightness: 1.12, saturation: 1.05 });
    case 'vintage':
      return pipeline
        .modulate({ brightness: 1.03, saturation: 0.85 })
        .tint({ r: 255, g: 240, b: 215 });
    default:
      return pipeline;
  }
}

// ─── Detect transparent photo slots in a template PNG ────────────────────────
// Scans the alpha channel at a reduced resolution, finds connected rectangular
// blocks of fully-transparent pixels, and returns native image coordinates.
async function detectPhotoSlots(templatePath, fullW, fullH, orientation = 'portrait') {
  const SCALE = Math.min(1, 600 / Math.max(fullW, fullH));
  const sw = Math.round(fullW * SCALE);
  const sh = Math.round(fullH * SCALE);
  const { data } = await sharp(templatePath)
    .resize(sw, sh, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const alphaAt = (x, y) => data[(y * sw + x) * 4 + 3];
 
  const isTransparent = (x, y) => alphaAt(x, y) < 128;
 
  const isOpaque = (x, y) => alphaAt(x, y) > 250;

  const visited = new Uint8Array(sw * sh);
  const components = [];
  const neighbors = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const minWidth = Math.max(4, sw * 0.05);
  const minHeight = Math.max(4, sh * 0.05);

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const start = y * sw + x;
      if (visited[start] || !isTransparent(x, y)) continue;
      visited[start] = 1;
      const queue = [start];
      let head = 0;
      let minX = x, maxX = x, minY = y, maxY = y, area = 0;
      while (head < queue.length) {
        const index = queue[head++];
        const currentX = index % sw;
        const currentY = Math.floor(index / sw);
        area++;
        minX = Math.min(minX, currentX); maxX = Math.max(maxX, currentX);
        minY = Math.min(minY, currentY); maxY = Math.max(maxY, currentY);
        for (const [dx, dy] of neighbors) {
          const nextX = currentX + dx;
          const nextY = currentY + dy;
          if (nextX < 0 || nextX >= sw || nextY < 0 || nextY >= sh) continue;
          const next = nextY * sw + nextX;
          if (!visited[next] && isTransparent(nextX, nextY)) {
            visited[next] = 1;
            queue.push(next);
          }
        }
      }

      
      const touchesEdge = minX === 0 || minY === 0 || maxX === sw - 1 || maxY === sh - 1;

      
      const rowHasGap = ry => { for (let xi = minX; xi <= maxX; xi++) if (!isOpaque(xi, ry)) return true; return false; };
      const colHasGap = cx => { for (let yi = minY; yi <= maxY; yi++) if (!isOpaque(cx, yi)) return true; return false; };
      let changed = true;
      while (changed) {
        changed = false;
        if (minX > 0 && colHasGap(minX - 1)) { minX--; changed = true; }
        if (maxX < sw - 1 && colHasGap(maxX + 1)) { maxX++; changed = true; }
        if (minY > 0 && rowHasGap(minY - 1)) { minY--; changed = true; }
        if (maxY < sh - 1 && rowHasGap(maxY + 1)) { maxY++; changed = true; }
      }

      const componentWidth = maxX - minX + 1;
      const componentHeight = maxY - minY + 1;
     
      const density = area / (componentWidth * componentHeight);
      if (!touchesEdge && componentWidth >= minWidth && componentHeight >= minHeight && density >= 0.5) {
       

        const x0 = Math.max(0, Math.round(minX / SCALE));
        const y0 = Math.max(0, Math.round(minY / SCALE));
        const x1 = Math.min(fullW, Math.round((maxX + 1) / SCALE));
        const y1 = Math.min(fullH, Math.round((maxY + 1) / SCALE));
        components.push({ x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) });
      }
    }
  }
  return components.sort((a, b) => a.y - b.y || a.x - b.x);
}

async function resizePhotoToSlot(photoPath, slot, filterType, fitMode = 'cover') {
  const width = Math.max(1, Math.round(Number(slot.width ?? slot.w) || 1));
  const height = Math.max(1, Math.round(Number(slot.height ?? slot.h) || 1));
  return applyFilter(
    sharp(photoPath).resize(width, height, {
      fit: 'cover',
      position: 'centre',
      ...HIGH_QUALITY_RESIZE,
    }),
    filterType
  ).toBuffer();
}

function getAbsoluteSlotPosition(slot) {
  return {
    left: Math.max(0, Math.round(Number(slot.x) || 0)),
    top: Math.max(0, Math.round(Number(slot.y) || 0)),
  };
}

async function processPortraitStrip(rawFilepaths, templatePath, outWidth, outHeight, filterType, customSlots = null, fitMode = 'cover') {
  const n = rawFilepaths.length;
  const detectedSlots = templatePath
    ? await detectPhotoSlots(templatePath, outWidth, outHeight, 'portrait')
    : [];
  let slots = Array.isArray(customSlots) && customSlots.length ? customSlots : detectedSlots;

  if (slots.length === 1 && n > 1) {
    const base = slots[0];
    const gap = 8;
    const slotH = Math.floor((base.h - gap * (n - 1)) / n);
    slots = Array.from({ length: n }, (_, i) => ({
      x: base.x, y: base.y + i * (slotH + gap), w: base.w, h: slotH,
    }));
  }

  if (slots.length === 0) {
    const gap = 16;
    const slotH = Math.floor((outHeight - gap * (n - 1)) / n);
    slots = Array.from({ length: n }, (_, i) => ({
      x: 0, y: i * (slotH + gap), w: outWidth, h: slotH,
    }));
  }

  return Promise.all(rawFilepaths.map(async (filePath, i) => {
    const slot = slots[i % slots.length];
    return { input: await resizePhotoToSlot(filePath, slot, filterType, fitMode), ...getAbsoluteSlotPosition(slot) };
  }));
}

function getLandscapeGridSlots(width, height, count) {
  const gap = Math.max(8, Math.round(Math.min(width, height) * 0.012));
  const inset = gap;
  const usableWidth = width - inset * 2;
  const usableHeight = height - inset * 2;
  const halfWidth = Math.floor((usableWidth - gap) / 2);
  const halfHeight = Math.floor((usableHeight - gap) / 2);

  if (count <= 1) return [{ x: inset, y: inset, w: usableWidth, h: usableHeight }];
  if (count === 2) return [
    { x: inset, y: inset, w: halfWidth, h: usableHeight },
    { x: inset + halfWidth + gap, y: inset, w: halfWidth, h: usableHeight },
  ];
  if (count === 3) {
    const primaryWidth = Math.floor((usableWidth - gap) / 2);
    const primaryHeight = Math.floor((usableHeight - gap) / 2);
    return [
      { x: inset, y: inset, w: primaryWidth, h: primaryHeight },
      { x: inset, y: inset + primaryHeight + gap, w: primaryWidth, h: primaryHeight },
      { x: inset + primaryWidth + gap, y: inset + primaryHeight + gap, w: primaryWidth, h: primaryHeight },
    ];
  }
  return Array.from({ length: count }, (_, index) => ({
    x: inset + (index % 2) * (halfWidth + gap),
    y: inset + Math.floor(index / 2) * (halfHeight + gap),
    w: halfWidth,
    h: halfHeight,
  }));
}

async function processLandscapeGrid(rawFilepaths, templatePath, outWidth, outHeight, filterType, customSlots = null, fitMode = 'cover') {
  // Landscape artwork can contain transparent regions that touch or overlap
  // after downsampling. Treating those regions as detected slots can create
  // oversized boxes and slice photos across neighboring grid cells. Use the
  // deterministic shot-count layout for compositing instead.
  const slots = Array.isArray(customSlots) && customSlots.length
    ? customSlots
    : getLandscapeGridSlots(outWidth, outHeight, rawFilepaths.length);
  return Promise.all(rawFilepaths.map(async (filePath, index) => {
    const slot = slots[index];
    return { input: await resizePhotoToSlot(filePath, slot, filterType, fitMode), ...getAbsoluteSlotPosition(slot) };
  }));
}

// ─── Fast DSLR trigger ────────────────────────────────────────────────────────
// 1. If digiCamControl GUI webserver (localhost:5513) is active, use it directly.
// 2. Else if CameraControl.exe GUI is running, talk to it via CameraControlRemoteCmd.exe.
// 3. Otherwise invoke CameraControlCmd.exe directly with explicit /folder + /filename,
//    non-blocking stdio, hard timeout cleanup, and /capturenoaf fallback.
const RAW_IMAGE_EXT_RE = /\.(nef|cr2|cr3|arw|dng|orf|raf|rw2)$/i;
const JPEG_IMAGE_EXT_RE = /\.(jpe?g)$/i;

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try { child.kill('SIGKILL'); } catch (_) {}
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch (_) {}
  }
}

function runDslrExecutable(exePath, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(exePath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeDslrProcess = child;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (activeDslrProcess === child) activeDslrProcess = null;
      killProcessTree(child);
      const err = new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.timedOut = true;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    }, timeoutMs);

    child.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr?.on('data', chunk => { stderr += chunk.toString(); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeDslrProcess === child) activeDslrProcess = null;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeDslrProcess === child) activeDslrProcess = null;
      resolve({ code, stdout, stderr });
    });
  });
}

function httpGetText(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk.toString(); });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ statusCode: res.statusCode || 0, body });
      });
    });
    req.setTimeout(timeoutMs, () => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error('HTTP request timed out'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isDigiGuiRunning() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq CameraControl.exe', '/NH'], { timeout: 2500, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(false);
      resolve(/CameraControl\.exe/i.test(stdout));
    });
  });
}

function parseDslrErrorOutput(output) {
  const text = String(output || '');
  if (/no connected device|no camera (?:is )?connected|no camera was found/i.test(text)) {
    return {
      noCamera: true,
      message: 'No DSLR camera detected by digiCamControl. Check the USB cable, power the camera ON, and close other camera apps (Windows Photos, Nikon/Canon utilities).',
    };
  }
  if (/TakePictureCard|SD card is full/i.test(text)) {
    return {
      fatal: true,
      message: 'DSLR capture failed: check if the camera SD card is full or locked.',
    };
  }
  if (/Transfer error/i.test(text)) {
    return {
      fatal: true,
      message: 'DSLR photo transfer failed over USB. Check the cable connection and camera USB/transfer settings.',
    };
  }
  if (/Timeout Error \(is the GUI running\?\)/i.test(text)) {
    return { guiUnavailable: true, message: 'digiCamControl GUI is not responding.' };
  }
  if (/Error occurred while capturing photo|Error capture|Capture error|response:error/i.test(text)) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    return {
      captureFailed: true,
      message: lines[lines.length - 1] || 'DSLR capture failed.',
    };
  }
  return null;
}

function tryResolveImageCandidate(candidatePath, rawFilepath) {
  if (!candidatePath || !fs.existsSync(candidatePath)) return false;
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (path.resolve(candidatePath) !== path.resolve(rawFilepath)) {
      fs.copyFileSync(candidatePath, rawFilepath);
    }
    return fs.existsSync(rawFilepath) && fs.statSync(rawFilepath).size > 0;
  } catch {
    return false;
  }
}

function resolveCapturedFile(rawFilepath, startedAtMs, extraDirs = [], hintPaths = [], beforeFiles = null) {
  if (tryResolveImageCandidate(rawFilepath, rawFilepath)) return rawFilepath;

  const baseNoExt = rawFilepath.replace(/\.[^.]+$/, '');
  const variantCandidates = [
    `${baseNoExt}.JPG`,
    `${baseNoExt}.jpeg`,
    `${baseNoExt}.JPEG`,
    `${rawFilepath}.jpg`,
    `${rawFilepath}.JPG`,
  ];
  for (const candidate of variantCandidates) {
    if (tryResolveImageCandidate(candidate, rawFilepath)) return rawFilepath;
  }

  for (const hint of hintPaths) {
    if (!hint || typeof hint !== 'string') continue;
    const cleaned = hint.trim().replace(/^["']|["']$/g, '');
    if (JPEG_IMAGE_EXT_RE.test(cleaned) && tryResolveImageCandidate(cleaned, rawFilepath)) {
      return rawFilepath;
    }
    for (const dir of [path.dirname(rawFilepath), ...extraDirs]) {
      if (!dir) continue;
      const joined = path.join(dir, path.basename(cleaned));
      if (JPEG_IMAGE_EXT_RE.test(joined) && tryResolveImageCandidate(joined, rawFilepath)) {
        return rawFilepath;
      }
    }
  }

  const outputDir = path.dirname(rawFilepath);
  const dirsToScan = [...new Set([outputDir, ...extraDirs].filter(Boolean))];
  const freshJpegs = [];
  let sawFreshRawOnly = false;
  for (const dir of dirsToScan) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    const isOutputDir = path.resolve(dir) === path.resolve(outputDir);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      if (beforeFiles && beforeFiles.has(fullPath)) continue;
      if (isOutputDir && /^(raw_|strip_|thumb_|print_)/i.test(entry)) continue;
      let stat;
      try { stat = fs.statSync(fullPath); } catch { continue; }
      if (!stat.isFile() || stat.size === 0 || stat.mtimeMs < startedAtMs - 2000) continue;
      if (JPEG_IMAGE_EXT_RE.test(entry)) {
        freshJpegs.push({ fullPath, mtimeMs: stat.mtimeMs });
      } else if (RAW_IMAGE_EXT_RE.test(entry)) {
        sawFreshRawOnly = true;
      }
    }
  }

  if (freshJpegs.length > 0) {
    freshJpegs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (tryResolveImageCandidate(freshJpegs[0].fullPath, rawFilepath)) {
      return rawFilepath;
    }
  }

  if (sawFreshRawOnly) {
    throw new Error('DSLR saved a RAW image instead of JPEG. Set your camera image quality to JPEG (or RAW + JPEG).');
  }
  return null;
}

async function waitForCapturedFile(rawFilepath, startedAtMs, extraDirs = [], getHintPaths = null, maxWaitMs = 8000, beforeFiles = null) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    let hints = [];
    if (typeof getHintPaths === 'function') {
      try { hints = (await getHintPaths()) || []; } catch (_) {}
    }
    const found = resolveCapturedFile(rawFilepath, startedAtMs, extraDirs, hints, beforeFiles);
    if (found) return found;
    await new Promise(r => setTimeout(r, 250));
  }
  return null;
}

function snapshotDirFiles(dirs) {
  const set = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      for (const entry of fs.readdirSync(dir)) {
        set.add(path.join(dir, entry));
      }
    } catch (_) {}
  }
  return set;
}

async function triggerViaWebserver(rawFilepath, startedAt) {
  let sessionData = null;
  try {
    const probe = await httpGetText(`${DIGI_WS_BASE}/session.json`, 700);
    if (probe.statusCode >= 400) return { available: false };
    try { sessionData = JSON.parse(probe.body); } catch (_) {}
  } catch {
    return { available: false };
  }

  const extraDirs = sessionData?.Folder ? [sessionData.Folder] : [];
  const beforeFiles = snapshotDirFiles([path.dirname(rawFilepath), ...extraDirs]);
  try {
    await httpGetText(`${DIGI_WS_BASE}/?slc=set&param1=session.useoriginalfilename&param2=false`, 1200);
  } catch (_) {}

  const captureUrl = `${DIGI_WS_BASE}/?slc=capture&param1=${encodeURIComponent(rawFilepath)}`;
  let resp = await httpGetText(captureUrl, 16000);
  let parsedErr = parseDslrErrorOutput(resp.body);
  if (parsedErr?.noCamera || parsedErr?.fatal) {
    throw new Error(parsedErr.message);
  }
  if (parsedErr?.captureFailed) {
    const noAfUrl = `${DIGI_WS_BASE}/?slc=capturenoaf&param1=${encodeURIComponent(rawFilepath)}`;
    resp = await httpGetText(noAfUrl, 16000);
    parsedErr = parseDslrErrorOutput(resp.body);
    if (parsedErr?.noCamera || parsedErr?.fatal) throw new Error(parsedErr.message);
  }

  const file = await waitForCapturedFile(rawFilepath, startedAt, extraDirs, async () => {
    try {
      const r = await httpGetText(`${DIGI_WS_BASE}/?slc=get&param1=lastcaptured`, 1000);
      return [r.body];
    } catch {
      return [];
    }
  }, 8000, beforeFiles);

  if (!file) {
    throw new Error('DSLR shutter was triggered via digiCamControl, but no JPEG photo arrived. Check camera transfer mode and JPEG quality.');
  }
  console.log('[DSLR] Captured via webserver:', file);
  return { available: true, file };
}

async function triggerViaRemoteCmd(rawFilepath, startedAt) {
  const beforeFiles = snapshotDirFiles([path.dirname(rawFilepath)]);
  const runRemote = (cmdArgs) => runDslrExecutable(DIGI_REMOTE, cmdArgs, 18000);
  let res = await runRemote(['/c', 'set session.useoriginalfilename false', '/c', `capture ${rawFilepath}`]);
  let combined = `${res.stdout}\n${res.stderr}`;
  let parsedErr = parseDslrErrorOutput(combined);
  if (parsedErr?.guiUnavailable) return { guiUnavailable: true };
  if (parsedErr?.noCamera || parsedErr?.fatal) throw new Error(parsedErr.message);

  let found = resolveCapturedFile(rawFilepath, startedAt, [], [], beforeFiles);
  if (!found && parsedErr?.captureFailed) {
    res = await runRemote(['/c', 'set session.useoriginalfilename false', '/c', `capturenoaf ${rawFilepath}`]);
    combined = `${res.stdout}\n${res.stderr}`;
    parsedErr = parseDslrErrorOutput(combined);
    if (parsedErr?.noCamera || parsedErr?.fatal) throw new Error(parsedErr.message);
  }

  if (!found) {
    found = await waitForCapturedFile(rawFilepath, startedAt, [], async () => {
      try {
        const last = await runDslrExecutable(DIGI_REMOTE, ['/c', 'get lastcaptured'], 2500);
        return last.stdout.split(/\r?\n/);
      } catch {
        return [];
      }
    }, 6000, beforeFiles);
  }

  if (!found) {
    throw new Error('digiCamControl GUI did not produce a JPEG photo. Check that the camera can focus/shoot and is set to JPEG.');
  }
  console.log('[DSLR] Captured via RemoteCmd:', found);
  return { file: found };
}

async function triggerViaCmd(rawFilepath, startedAt) {
  const folder = path.dirname(rawFilepath);
  const beforeFiles = snapshotDirFiles([folder]);
  const runCapture = async (captureFlag) => {
    try {
      return await runDslrExecutable(DIGI_CMD, ['/folder', folder, '/filename', rawFilepath, captureFlag], 20000);
    } catch (err) {
      if (err.timedOut) {
        const lateFile = resolveCapturedFile(rawFilepath, startedAt, [folder], [], beforeFiles);
        if (lateFile) return { code: 0, stdout: err.stdout || '', stderr: err.stderr || '' };
        throw new Error('DSLR capture timed out after 20s. If the camera cannot autofocus in low light, switch the lens to MF or ensure no other camera app is open.');
      }
      throw new Error('DSLR capture failed: ' + err.message);
    }
  };

  let res = await runCapture('/capture');
  let combined = `${res.stdout}\n${res.stderr}`;
  let parsedErr = parseDslrErrorOutput(combined);
  if (parsedErr?.noCamera || parsedErr?.fatal) {
    throw new Error(parsedErr.message);
  }

  const hintPaths = [];
  const transferMatch = combined.match(/Transfer done\s*:\s*(.+)/i);
  if (transferMatch?.[1]) hintPaths.push(transferMatch[1].trim());

  let found = resolveCapturedFile(rawFilepath, startedAt, [folder], hintPaths, beforeFiles);
  if (!found) {
    console.warn('[DSLR] /capture did not produce image; retrying with /capturenoaf…');
    res = await runCapture('/capturenoaf');
    combined = `${res.stdout}\n${res.stderr}`;
    parsedErr = parseDslrErrorOutput(combined);
    if (parsedErr?.noCamera || parsedErr?.fatal) {
      throw new Error(parsedErr.message);
    }
    const retryMatch = combined.match(/Transfer done\s*:\s*(.+)/i);
    if (retryMatch?.[1]) hintPaths.push(retryMatch[1].trim());
    found = resolveCapturedFile(rawFilepath, startedAt, [folder], hintPaths, beforeFiles);
  }

  if (!found) {
    const tail = combined.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-2).join(' — ');
    throw new Error(tail ? `DSLR did not save a photo (${tail})` : 'DSLR did not save a photo. Check USB connection, camera mode, and JPEG quality.');
  }
  console.log('[DSLR] Captured via CameraControlCmd:', found);
  return found;
}

async function triggerDslrCaptureOnce(rawFilepath) {
  if (!DIGI_CAM_DIR || !fs.existsSync(DIGI_CMD)) {
    throw new Error('digiCamControl was not found. Choose its installation folder in Settings → Storage & System before using DSLR mode.');
  }
  const targetDir = path.dirname(rawFilepath);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const startedAt = Date.now();

  const wsResult = await triggerViaWebserver(rawFilepath, startedAt);
  if (wsResult.available) return wsResult.file;

  if (await isDigiGuiRunning() && fs.existsSync(DIGI_REMOTE)) {
    const remoteResult = await triggerViaRemoteCmd(rawFilepath, startedAt);
    if (!remoteResult.guiUnavailable) return remoteResult.file;
  }

  return triggerViaCmd(rawFilepath, startedAt);
}

function triggerDslrCapture(rawFilepath) {
  const run = dslrCaptureLock.then(() => triggerDslrCaptureOnce(rawFilepath));
  dslrCaptureLock = run.catch(() => {});
  return run;
}

async function startDslrLiveView() {
  if (!DIGI_CAM_DIR) {
    return { available: false, guiRunning: false, canLaunchGui: false, reason: 'digiCamControl not configured' };
  }
  const canLaunchGui = Boolean(DIGI_GUI && fs.existsSync(DIGI_GUI));
  try {
    const probe = await httpGetText(`${DIGI_WS_BASE}/session.json`, 700);
    if (probe.statusCode >= 400) {
      const guiRunning = await isDigiGuiRunning();
      return { available: false, guiRunning, canLaunchGui };
    }
  } catch {
    const guiRunning = await isDigiGuiRunning();
    return { available: false, guiRunning, canLaunchGui };
  }

  try {
    await httpGetText(`${DIGI_WS_BASE}/?CMD=LiveViewWnd_Show`, 1500);
  } catch (_) {}
  setTimeout(() => {
    httpGetText(`${DIGI_WS_BASE}/?CMD=All_Minimize`, 1000).catch(() => {});
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.focus(); } catch (_) {}
    }
  }, 350);

  return {
    available: true,
    guiRunning: true,
    canLaunchGui,
    streamUrl: `http://localhost:${PORT}/dslr-liveview.jpg`,
  };
}

async function stopDslrLiveView() {
  try {
    await httpGetText(`${DIGI_WS_BASE}/?CMD=LiveViewWnd_Hide`, 800);
    return { stopped: true };
  } catch {
    return { stopped: false };
  }
}

async function launchDigiCamControlGui() {
  if (!DIGI_GUI || !fs.existsSync(DIGI_GUI)) {
    throw new Error('CameraControl.exe was not found in the selected digiCamControl directory.');
  }
  if (!(await isDigiGuiRunning())) {
    const child = spawn(DIGI_GUI, [], {
      detached: true,
      stdio: 'ignore',
      cwd: DIGI_CAM_DIR,
    });
    child.unref();
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const probe = await httpGetText(`${DIGI_WS_BASE}/session.json`, 500);
      if (probe.statusCode < 400) {
        return startDslrLiveView();
      }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 400));
  }
  return startDslrLiveView();
}

// ─── Electron boilerplate ─────────────────────────────────────────────────────
if (require('electron-squirrel-startup')) app.quit();

const createWindow = () => {
  mainWindow = new BrowserWindow({
    title: 'BorderLens',
    width: 1920,
    height: 1080,
    show: false,
    backgroundColor: '#0B0B0F',
    autoHideMenuBar: true,
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Allow the renderer to load images and connect to localhost servers
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType === 'mainFrame') {
      const responseHeaders = { ...details.responseHeaders };
      responseHeaders['Content-Security-Policy'] = [
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: http://localhost:* ws://localhost:* https:;"
      ];
      return callback({ responseHeaders });
    }
    callback({ responseHeaders: details.responseHeaders });
  });

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[renderer console] [${level}] ${message} (${sourceId}:${line})`);
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error(`[renderer fail-load] ${errorCode}: ${errorDescription} (${validatedURL})`);
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.maximize();
    mainWindow.show();
  });

  mainWindow.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);
  // mainWindow.webContents.openDevTools(); // uncomment if debugging is needed
};

// ─── IPC Handlers ─────────────────────────────────────────────────────────────
// Backfill thumbnails for any strip that doesn't have one yet
async function backfillThumbnails() {
  if (!fs.existsSync(OUTPUT_DIR)) return;
  const files = fs.readdirSync(OUTPUT_DIR);
  const strips = files.filter(f => /^strip_.*\.jpg$/.test(f));
  for (const stripFile of strips) {
    const ts        = stripFile.replace(/^strip_/, '').replace(/\.jpg$/, '');
    const thumbFile = `thumb_${ts}.jpg`;
    const thumbPath = path.join(OUTPUT_DIR, thumbFile);
    if (!fs.existsSync(thumbPath)) {
      try {
        await sharp(path.join(OUTPUT_DIR, stripFile))
          .resize(300, null, HIGH_QUALITY_RESIZE)
          .jpeg({ quality: 90, chromaSubsampling: '4:4:4' })
          .toFile(thumbPath);
        console.log('[thumb] generated', thumbFile);
      } catch (e) {
        console.warn('[thumb] failed for', stripFile, e.message);
      }
    }
  }
}

app.whenReady().then(() => {
  configurePaths();
  createWindow();

  const builtinTemplatesPromise = ensureDefaultTemplates(OUTPUT_DIR);
  startServer();
  builtinTemplatesPromise.then(() => {
    setTimeout(() => {
      backfillThumbnails().catch(e => console.warn('[thumb] backfill error:', e));
    }, 1200);
  });
  if (cloudClientConfigured) {
    cleanupExpiredCloudSessions().catch(error => { logCloudError('startup cleanup', error); });
  }

  ipcMain.handle('get-builtin-templates', async () => {
    const result = await builtinTemplatesPromise;
    return result.templates;
  });
  ipcMain.handle('get-settings', () => ({
    outputDir: OUTPUT_DIR,
    digiCamControlPath: DIGI_CAM_DIR,
    digiCamControlAvailable: Boolean(DIGI_CAM_DIR),
    eventBranding: getPublicBranding(),
  }));

  ipcMain.handle('pick-brand-logo', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Select Event Logo (PNG recommended)',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      properties: ['openFile'],
    });
    if (canceled || filePaths.length === 0) return null;
    const targetPath = path.join(app.getPath('userData'), 'event-brand-logo.png');
    await sharp(filePaths[0])
      .resize({ width: 520, withoutEnlargement: true })
      .png()
      .toFile(targetPath);
    const stat = fs.statSync(targetPath);
    eventBranding.logoPath = targetPath;
    eventBranding.cloudLogoUrl = '';
    eventBranding.cloudLogoSig = `${cloudConfig.cloudName || ''}:${stat.size}:${Math.round(stat.mtimeMs)}`;
    saveSettings();
    return getPublicBranding();
  });

  ipcMain.handle('pick-brand-background', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Select Event Background Wallpaper',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      properties: ['openFile'],
    });
    if (canceled || filePaths.length === 0) return null;
    const targetPath = path.join(app.getPath('userData'), 'event-brand-bg.jpg');
    await sharp(filePaths[0])
      .resize({ width: 1920, withoutEnlargement: true })
      .jpeg({ quality: 88 })
      .toFile(targetPath);
    eventBranding.bgPath = targetPath;
    saveSettings();
    return getPublicBranding();
  });

  ipcMain.handle('save-event-branding', (event, { title = '', subtitle = '', clearLogo = false, clearBg = false, bgOverlayOpacity } = {}) => {
    eventBranding.title = String(title || '').trim().slice(0, 80);
    eventBranding.subtitle = String(subtitle || '').trim().slice(0, 140);
    if (bgOverlayOpacity !== undefined && Number.isFinite(Number(bgOverlayOpacity))) {
      eventBranding.bgOverlayOpacity = Math.max(0, Math.min(0.9, Number(bgOverlayOpacity)));
    }
    if (clearLogo) {
      if (eventBranding.logoPath && fs.existsSync(eventBranding.logoPath)) {
        try { fs.unlinkSync(eventBranding.logoPath); } catch (_) {}
      }
      eventBranding.logoPath = '';
      eventBranding.cloudLogoUrl = '';
      eventBranding.cloudLogoSig = '';
    }
    if (clearBg) {
      if (eventBranding.bgPath && fs.existsSync(eventBranding.bgPath)) {
        try { fs.unlinkSync(eventBranding.bgPath); } catch (_) {}
      }
      eventBranding.bgPath = '';
    }
    saveSettings();
    return getPublicBranding();
  });

  ipcMain.handle('get-cloud-status', async () => {
    if (!cloudClientConfigured) return { configured: false, online: false, reason: 'Missing local .env credentials.' };
    try {
      await cloudinary.api.ping();
      await cleanupExpiredCloudSessions();
      return { configured: true, online: true };
    } catch (err) {
      const details = logCloudError('status check', err);
      return { configured: true, online: false, reason: details.message, httpCode: details.httpCode };
    }
  });

  ipcMain.handle('get-cloud-config', () => {
    loadCloudEnvironment();
    configureCloudinary();
    return {
      cloudName: cloudConfig.cloudName || '',
      apiKey: cloudConfig.apiKey || '',
      hasSecret: Boolean(cloudConfig.apiSecret),
      viewerUrl: cloudConfig.viewerUrl || 'https://froshitech.github.io/BorderLens/viewer.html',
      isConfigured: cloudClientConfigured,
    };
  });

  ipcMain.handle('save-cloud-config', async (event, config) => {
    if (!config || typeof config !== 'object') throw new Error('Invalid cloud config');
    const cloudName = cleanCloudValue(config.cloudName);
    const apiKey = cleanCloudValue(config.apiKey);
    let apiSecret = cleanCloudValue(config.apiSecret);
    if (!apiSecret && cloudConfig.apiSecret) {
      apiSecret = cloudConfig.apiSecret;
    }
    const viewerUrl = cleanCloudValue(config.viewerUrl) || 'https://froshitech.github.io/BorderLens/viewer.html';

    const toSave = { cloudName, apiKey, apiSecret, viewerUrl };
    fs.mkdirSync(path.dirname(CLOUD_CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CLOUD_CONFIG_FILE, JSON.stringify(toSave, null, 2), { mode: 0o600 });

    loadCloudEnvironment();
    configureCloudinary();

    if (!cloudClientConfigured) {
      return { success: false, online: false, reason: 'Please provide Cloud Name, API Key, and API Secret.' };
    }

    try {
      await cloudinary.api.ping();
      return { success: true, online: true, message: 'Cloudinary connected successfully!' };
    } catch (err) {
      const details = logCloudError('test-saved-credentials', err);
      return { success: false, online: false, reason: details.message };
    }
  });

  ipcMain.handle('reset-cloud-config', () => {
    try {
      if (CLOUD_CONFIG_FILE && fs.existsSync(CLOUD_CONFIG_FILE)) {
        fs.unlinkSync(CLOUD_CONFIG_FILE);
      }
    } catch (_) {}
    loadCloudEnvironment();
    configureCloudinary();
    return { success: true };
  });

  ipcMain.handle('test-and-cleanup-cloud', async () => {
    loadCloudEnvironment();
    configureCloudinary();
    if (!cloudClientConfigured) return { configured: false, online: false, reason: 'Missing Cloudinary credentials. Please configure them in Settings below.' };
    try {
      await cloudinary.api.ping();
      const cleanup = await cleanupExpiredCloudSessions();
      return { configured: true, online: true, deleted: cleanup.deleted };
    } catch (err) {
      const details = logCloudError('test and cleanup', err);
      return { configured: true, online: false, reason: details.message, httpCode: details.httpCode };
    }
  });

  async function ensureBrandCloudLogo() {
    if (!eventBranding.logoPath || !fs.existsSync(eventBranding.logoPath)) return;
    try {
      const stat = fs.statSync(eventBranding.logoPath);
      const sig = `${cloudConfig.cloudName || ''}:${stat.size}:${Math.round(stat.mtimeMs)}`;
      if (eventBranding.cloudLogoUrl && eventBranding.cloudLogoSig === sig) return;
      const uploaded = await getCloudinaryClient().uploader.upload(eventBranding.logoPath, {
        folder: 'photobooth/_brand',
        public_id: 'logo',
        resource_type: 'image',
        overwrite: true,
        invalidate: true,
      });
      eventBranding.cloudLogoUrl = uploaded.secure_url || '';
      eventBranding.cloudLogoSig = sig;
      saveSettings();
    } catch (err) {
      const details = logCloudError('brand logo upload', err);
      console.warn('[cloud] Brand logo upload skipped:', details.message);
    }
  }

  ipcMain.handle('upload-session-cloud', async (event, sessionId) => {
    loadCloudEnvironment();
    configureCloudinary();
    await ensureBrandCloudLogo();
    if (typeof sessionId !== 'string' || !sessionId.trim() || path.basename(sessionId) !== sessionId) {
      throw new Error('Invalid session ID.');
    }
    const stripFile = `strip_${sessionId}.jpg`;
    const stripPath = path.join(OUTPUT_DIR, stripFile);
    if (!fs.existsSync(stripPath)) throw new Error('Final strip not found for this session.');

    const rawFiles = getRawFilesForSession(sessionId, stripPath);
    const loopFile = `loop_${sessionId}.gif`;
    const loopPath = path.join(OUTPUT_DIR, loopFile);
    const reelFile = findReelFilename(sessionId);

    const cachedSession = getCloudSessions()[sessionId];
    if (hasCloudAssetCache(cachedSession, rawFiles.length, Boolean(reelFile))) {
      const cloudShareUrl = buildCloudViewerUrl(cachedSession);
      if (cachedSession.cloudShareUrl !== cloudShareUrl) {
        saveCloudSession(sessionId, { ...cachedSession, cloudShareUrl });
      }
      return { ...cachedSession, cloudShareUrl, cached: true };
    }

    let stripUrl = cachedSession?.stripUrl;
    if (!stripUrl) {
      const uploadResult = await uploadCloudResource(stripPath, sessionId);
      stripUrl = uploadResult.secure_url;
    }

    const cachedRawUrls = Array.isArray(cachedSession?.rawUrls) ? cachedSession.rawUrls : [];
    const needRawUpload = rawFiles.length > 0 && cachedRawUrls.length !== rawFiles.length;

    let boomerangUrl = cachedSession?.boomerangUrl || null;
    const needLoopUpload = fs.existsSync(loopPath) && !boomerangUrl;
    let reelUrl = cachedSession?.reelUrl || null;
    const needReelUpload = Boolean(reelFile) && !reelUrl;

    const filesToUpload = [
      ...(needRawUpload ? rawFiles : []),
      ...(needLoopUpload ? [loopFile] : []),
      ...(needReelUpload ? [reelFile] : []),
    ];

    const secondaryResults = await Promise.allSettled(
      filesToUpload.map(file => uploadCloudResource(path.join(OUTPUT_DIR, file), sessionId))
    );

    const rawUploadCount = needRawUpload ? rawFiles.length : 0;
    const rawUrls = needRawUpload
      ? secondaryResults
        .slice(0, rawUploadCount)
        .filter(result => result.status === 'fulfilled')
        .map(result => result.value.secure_url)
      : cachedRawUrls;

    let extraIndex = rawUploadCount;
    if (needLoopUpload) {
      const loopResult = secondaryResults[extraIndex++];
      boomerangUrl = loopResult?.status === 'fulfilled' ? loopResult.value.secure_url : null;
    }
    if (needReelUpload) {
      const reelResult = secondaryResults[extraIndex++];
      reelUrl = reelResult?.status === 'fulfilled' ? reelResult.value.secure_url : null;
    }

    secondaryResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        const details = logCloudError(`optional upload ${filesToUpload[index]}`, result.reason);
        console.warn(`[cloud] Optional upload skipped for ${filesToUpload[index]}: ${details.message}`);
      }
    });

    const cloudShareUrl = buildCloudViewerUrl({ stripUrl, rawUrls, boomerangUrl, reelUrl });
    const cloudSession = { cloudShareUrl, stripUrl, rawUrls, boomerangUrl, reelUrl };
    saveCloudSession(sessionId, cloudSession);
    cleanupExpiredCloudSessions().catch(error => { logCloudError('post-upload cleanup', error); });
    return { ...cloudSession, loopUrl: boomerangUrl, reelUrl, cached: false };
  });

  ipcMain.handle('get-system-printers', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return [];
    return mainWindow.webContents.getPrintersAsync();
  });

  ipcMain.handle('get-saved-printer', () => {
    let config = {};
    try { config = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
    return config.printerName || null;
  });

  ipcMain.handle('get-printer-config', () => {
    let config = {};
    try { config = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
    return {
      printerName: config.printerName || null,
      paperType: config.paperType || 'matte',
      printQuality: config.printQuality || 'high',
      stripLayout: config.stripLayout || 'dual',
      silentPrint: config.silentPrint !== false,
    };
  });

  ipcMain.handle('save-printer-selection', (event, printerName) => {
    if (printerName !== null && typeof printerName !== 'string') {
      throw new Error('Invalid printer selection.');
    }
    let config = {};
    try { config = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
    config.outputDir = OUTPUT_DIR;
    config.digiCamControlPath = DIGI_CAM_DIR;
    config.printerName = printerName || null;
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(config, null, 2));
    return config.printerName;
  });

  ipcMain.handle('save-printer-config', (event, { printerName, paperType, printQuality, stripLayout, silentPrint } = {}) => {
    let config = {};
    try { config = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
    config.outputDir = OUTPUT_DIR;
    config.digiCamControlPath = DIGI_CAM_DIR;
    if (printerName !== undefined) config.printerName = printerName || null;
    if (paperType) config.paperType = paperType;
    if (printQuality) config.printQuality = printQuality;
    if (stripLayout) config.stripLayout = stripLayout;
    if (silentPrint !== undefined) config.silentPrint = Boolean(silentPrint);
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(config, null, 2));
    return {
      printerName: config.printerName || null,
      paperType: config.paperType || 'matte',
      printQuality: config.printQuality || 'high',
      stripLayout: config.stripLayout || 'dual',
      silentPrint: config.silentPrint !== false,
    };
  });

  ipcMain.handle('open-printer-preferences', async (event, printerName) => {
    if (!printerName) {
      exec('control printers');
      return { success: true };
    }
    const safeName = printerName.replace(/"/g, '\"');
    exec(`rundll32.exe printui.dll,PrintUIEntry /e /n "${safeName}"`, (err) => {
      if (err) console.error('Failed to open printer preferences:', err);
    });
    return { success: true };
  });

  ipcMain.handle('select-output-folder', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose PhotoBooth output directory',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    OUTPUT_DIR = result.filePaths[0];
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    saveSettings();
    return OUTPUT_DIR;
  });

  ipcMain.handle('open-output-folder', async () => {
    const error = await shell.openPath(OUTPUT_DIR);
    if (error) throw new Error(error);
    return OUTPUT_DIR;
  });

  ipcMain.handle('pick-digicamcontrol-directory', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose digiCamControl directory',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const dir = result.filePaths[0];
    if (!fs.existsSync(path.join(dir, 'CameraControlCmd.exe'))
      || !fs.existsSync(path.join(dir, 'CameraControlRemoteCmd.exe'))) {
      throw new Error('Selected directory must contain both CameraControlCmd.exe and CameraControlRemoteCmd.exe.');
    }
    DIGI_CAM_DIR = dir;
    updateDigiCommands();
    saveSettings();
    return DIGI_CAM_DIR;
  });

  // ── capture-dslr: fast single raw shot ─────────────────────────────────────
  ipcMain.handle('capture-dslr', async (event, sessionTs, shotIdx) => {
    if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const rawFilepath = path.join(OUTPUT_DIR, `raw_dslr_${sessionTs}_${shotIdx}.jpg`);
    await triggerDslrCapture(rawFilepath);
    return rawFilepath;
  });

  ipcMain.handle('start-dslr-liveview', () => startDslrLiveView());
  ipcMain.handle('stop-dslr-liveview', () => stopDslrLiveView());
  ipcMain.handle('launch-digicamcontrol', () => launchDigiCamControlGui());

  // ── capture-webcam: save base64 frame ──────────────────────────────────────
  ipcMain.handle('capture-webcam', async (event, base64Data, sessionTs, shotIdx) => {
    if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const rawFilepath = path.join(OUTPUT_DIR, `raw_webcam_${sessionTs}_${shotIdx}.jpg`);
    fs.writeFileSync(rawFilepath, base64Data.split(';base64,').pop(), { encoding: 'base64' });
    return rawFilepath;
  });

  // ── capture-single-shot: retake one specific index ──────────────────────────
  // Used by the Review step to replace a single frame without re-capturing all
  ipcMain.handle('capture-single-shot', async (event, mode, base64OrNull, sessionTs, shotIdx) => {
    if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    if (mode === 'webcam') {
      const rawFilepath = path.join(OUTPUT_DIR, `raw_webcam_${sessionTs}_${shotIdx}.jpg`);
      fs.writeFileSync(rawFilepath, base64OrNull.split(';base64,').pop(), { encoding: 'base64' });
      return rawFilepath;
    } else {
      const rawFilepath = path.join(OUTPUT_DIR, `raw_dslr_${sessionTs}_${shotIdx}.jpg`);
      await triggerDslrCapture(rawFilepath);
      return rawFilepath;
    }
  });

  // ── get-template-info: returns actual pixel dimensions + detected photo slots ──
  ipcMain.handle('get-template-info', async (event, templatePath) => {
    if (!templatePath || !fs.existsSync(templatePath)) return null;
    try {
      const meta = await sharp(templatePath).metadata();
      const orientation = meta.width > meta.height ? 'landscape' : 'portrait';
      const slots = await detectPhotoSlots(templatePath, meta.width, meta.height, orientation);
      return { width: meta.width, height: meta.height, orientation, slots };
    } catch {
      return null;
    }
  });

  ipcMain.handle('detect-template-slots', async (event, templatePath) => {
    if (!templatePath || !fs.existsSync(templatePath)) {
      throw new Error('Template file was not found.');
    }
    const meta = await sharp(templatePath).metadata();
    if (!meta.width || !meta.height) throw new Error('Template dimensions are unavailable.');
    const slots = await detectPhotoSlots(
      templatePath,
      meta.width,
      meta.height,
      meta.width > meta.height ? 'landscape' : 'portrait'
    );
    return slots.map(slot => ({
      x: slot.x,
      y: slot.y,
      width: slot.w,
      height: slot.h,
    }));
  });

  // ── process-strip: composite + thumbnail ────────────────────────────────────
  ipcMain.handle('process-strip', async (event, rawFilepaths, templatePath, filterType = 'normal', orientation = null, customSlots = null, fitMode = 'cover', sessionTs = null) => {
    let ts = (typeof sessionTs === 'string' && sessionTs.trim()) ? sessionTs.trim() : null;
    if (!ts && rawFilepaths && rawFilepaths.length > 0) {
      const m = path.basename(rawFilepaths[0]).match(/^raw_(?:dslr|webcam)_(.+?)_\d+\.jpg$/);
      if (m) ts = m[1];
    }
    if (!ts) ts = new Date().toISOString().replace(/[:.]/g, '-');
    const finalFilename = `strip_${ts}.jpg`;
    const thumbFilename = `thumb_${ts}.jpg`;
    const finalFilepath = path.join(OUTPUT_DIR, finalFilename);
    const thumbFilepath = path.join(OUTPUT_DIR, thumbFilename);

    const hasTemplate = templatePath && fs.existsSync(templatePath);
    let outWidth, outHeight;

    // ── Step 1: Determine canvas size ─────────────────────────────────────────
    if (hasTemplate) {
      const meta = await sharp(templatePath).metadata();
      outWidth  = meta.width;
      outHeight = meta.height;
      orientation = orientation || (outWidth > outHeight ? 'landscape' : 'portrait');
    } else if (rawFilepaths.length === 1) {
      outWidth = 1920; outHeight = 1080;
    } else {
      const STRIP_W = 900, SHOT_H = 600, GAP = 16;
      outWidth  = STRIP_W;
      outHeight = SHOT_H * rawFilepaths.length + GAP * (rawFilepaths.length - 1);
    }

    const n = rawFilepaths.length;
    // Landscape templates use an explicit grid so alpha-channel row artifacts
    // can never turn a photo into thin horizontal bands.
    let compositeInputs;
    if (orientation === 'landscape' && hasTemplate) {
      compositeInputs = await processLandscapeGrid(rawFilepaths, templatePath, outWidth, outHeight, filterType, customSlots, fitMode);
    } else if (hasTemplate || orientation === 'portrait') {
      compositeInputs = await processPortraitStrip(rawFilepaths, templatePath, outWidth, outHeight, filterType, customSlots, fitMode);
    } else if (n === 1) {
      const buf = await resizePhotoToSlot(rawFilepaths[0], { x: 0, y: 0, w: outWidth, h: outHeight }, filterType);
      compositeInputs = [{ input: buf, top: 0, left: 0 }];
    } else {
      compositeInputs = await processPortraitStrip(rawFilepaths, null, outWidth, outHeight, filterType);
    }

    // ── Step 4: Composite template on top ─────────────────────────────────────
    const layers = hasTemplate
      ? [
        ...compositeInputs,
        { input: await sharp(templatePath).toBuffer(), top: 0, left: 0 },
      ]
      : compositeInputs;

    // ── Step 5: Write final strip ─────────────────────────────────────────────
    await sharp({
      create: { width: outWidth, height: outHeight, channels: 4, background: { r: 15, g: 23, b: 42, alpha: 1 } }
    })
      .composite(layers)
      .jpeg(HIGH_QUALITY_JPEG)
      .toFile(finalFilepath);

    // ── Step 6: Write thumbnail ───────────────────────────────────────────────
    await sharp(finalFilepath)
      .resize(300, null, HIGH_QUALITY_RESIZE)
      .jpeg({ quality: 90, chromaSubsampling: '4:4:4' })
      .toFile(thumbFilepath);

    const u = urls(finalFilename);
    let loopUrl = null;
    if (n >= 2) {
      const loopFilename = `loop_${ts}.gif`;
      const loopFilepath = path.join(OUTPUT_DIR, loopFilename);
      const frameWidth = 480;
      const frameHeight = 360;
      const frameBuffers = await Promise.all(rawFilepaths.map(filePath =>
        applyFilter(
          sharp(filePath).resize(frameWidth, frameHeight, {
            fit: 'cover',
            position: 'entropy',
            ...HIGH_QUALITY_RESIZE,
          }),
          filterType
        ).ensureAlpha().raw().toBuffer()
      ));
      const encoder = new GIFEncoder(frameWidth, frameHeight, 'neuquant', false, n);
      encoder.setRepeat(0);
      encoder.setDelay(700);
      encoder.start();
      frameBuffers.forEach(frame => encoder.addFrame(frame));
      encoder.finish();
      fs.writeFileSync(loopFilepath, encoder.out.getData());
      loopUrl = `http://localhost:${PORT}/photos/${loopFilename}`;
    }
    return {
      filename: finalFilename,
      thumbUrl: u.thumbUrl,
      photoUrl: u.photoUrl,
      shareUrl: u.shareUrl,
      loopUrl,
    };
  });

  // ── save-session-reel: store 9:16 vertical reel video ───────────────────────
  ipcMain.handle('save-session-reel', async (event, { sessionTs, buffer, ext = 'mp4' } = {}) => {
    if (typeof sessionTs !== 'string' || !sessionTs || sessionTs !== path.basename(sessionTs)) {
      throw new Error('Invalid session timestamp.');
    }
    const safeExt = ext === 'webm' ? 'webm' : 'mp4';
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const reelFilename = `reel_${sessionTs}.${safeExt}`;
    const reelFilepath = path.join(OUTPUT_DIR, reelFilename);
    const data = buffer instanceof Uint8Array ? Buffer.from(buffer) : Buffer.from(buffer || []);
    if (data.length === 0) throw new Error('Empty reel buffer.');
    fs.writeFileSync(reelFilepath, data);
    return {
      filename: reelFilename,
      reelUrl: `http://localhost:${PORT}/photos/${reelFilename}`,
    };
  });

  function computeOutputStorageStats() {
    const empty = {
      outputDir: OUTPUT_DIR || '',
      totalBytes: 0,
      freeBytes: null,
      strips: { count: 0, bytes: 0 },
      thumbs: { count: 0, bytes: 0 },
      raws: { count: 0, bytes: 0 },
      gifs: { count: 0, bytes: 0 },
      reels: { count: 0, bytes: 0 },
      other: { count: 0, bytes: 0 },
    };
    if (!OUTPUT_DIR || !fs.existsSync(OUTPUT_DIR)) return empty;
    try {
      if (typeof fs.statfsSync === 'function') {
        const fsStats = fs.statfsSync(OUTPUT_DIR);
        empty.freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
      }
    } catch (_) {}

    let entries = [];
    try { entries = fs.readdirSync(OUTPUT_DIR); } catch { return empty; }

    for (const filename of entries) {
      const fullPath = path.join(OUTPUT_DIR, filename);
      let stat;
      try { stat = fs.statSync(fullPath); } catch { continue; }
      if (!stat.isFile()) continue;
      const size = Number(stat.size) || 0;
      empty.totalBytes += size;
      if (/^strip_.*\.jpg$/i.test(filename)) {
        empty.strips.count += 1;
        empty.strips.bytes += size;
      } else if (/^thumb_.*\.jpg$/i.test(filename)) {
        empty.thumbs.count += 1;
        empty.thumbs.bytes += size;
      } else if (/^raw_(?:dslr|webcam)_.*\.(?:jpg|jpeg|png)$/i.test(filename)) {
        empty.raws.count += 1;
        empty.raws.bytes += size;
      } else if (/^loop_.*\.gif$/i.test(filename)) {
        empty.gifs.count += 1;
        empty.gifs.bytes += size;
      } else if (/^reel_.*\.(?:mp4|webm)$/i.test(filename)) {
        empty.reels.count += 1;
        empty.reels.bytes += size;
      } else {
        empty.other.count += 1;
        empty.other.bytes += size;
      }
    }
    return empty;
  }

  ipcMain.handle('get-storage-stats', () => computeOutputStorageStats());

  ipcMain.handle('cleanup-storage-media', (event, { mode = 'reels' } = {}) => {
    if (!OUTPUT_DIR || !fs.existsSync(OUTPUT_DIR)) {
      return { deletedCount: 0, freedBytes: 0, stats: computeOutputStorageStats() };
    }
    const entries = fs.readdirSync(OUTPUT_DIR);
    let deletedCount = 0;
    let freedBytes = 0;

    for (const filename of entries) {
      const isRaw = /^raw_(?:dslr|webcam)_.*\.(?:jpg|jpeg|png)$/i.test(filename);
      const isGif = /^loop_.*\.gif$/i.test(filename);
      const isReel = /^reel_.*\.(?:mp4|webm)$/i.test(filename);

      let shouldDelete = false;
      if (mode === 'reels' && isReel) shouldDelete = true;
      else if (mode === 'raws' && isRaw) shouldDelete = true;
      else if (mode === 'all_extras' && (isRaw || isGif || isReel)) shouldDelete = true;

      if (!shouldDelete) continue;
      const fullPath = path.join(OUTPUT_DIR, filename);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        fs.unlinkSync(fullPath);
        deletedCount += 1;
        freedBytes += Number(stat.size) || 0;
      } catch (_) {}
    }

    return {
      deletedCount,
      freedBytes,
      stats: computeOutputStorageStats(),
    };
  });

  ipcMain.handle('export-analytics-csv', async (event, { csvContent = '', defaultFilename = 'borderlens-event-report.csv' } = {}) => {
    const safeName = path.basename(String(defaultFilename || 'borderlens-event-report.csv')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const docsDir = (() => { try { return app.getPath('documents'); } catch { return OUTPUT_DIR || process.cwd(); } })();
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Export Event Session Analytics (CSV)',
      defaultPath: path.join(docsDir, safeName),
      filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }],
    });
    if (canceled || !filePath) return { canceled: true, filePath: null };
    fs.writeFileSync(filePath, '\uFEFF' + String(csvContent || ''), 'utf8');
    return { canceled: false, filePath };
  });

  // ── list-sessions ───────────────────────────────────────────────────────────
  ipcMain.handle('list-sessions', async () => {
    if (!fs.existsSync(OUTPUT_DIR)) return [];
    const files = fs.readdirSync(OUTPUT_DIR);
    const stripFiles = files.filter(f => /^strip_.*\.jpg$/.test(f));

    return stripFiles.map(stripFile => {
      const ts        = stripFile.replace(/^strip_/, '').replace(/\.jpg$/, '');
      const stripPath = path.join(OUTPUT_DIR, stripFile);
      const stripStat = fs.statSync(stripPath);

      const rawFileNames = getRawFilesForSession(ts, stripPath);
      const rawFiles = rawFileNames.map(f => {
        try {
          const stat = fs.statSync(path.join(OUTPUT_DIR, f));
          return { filename: f, mtime: stat.mtimeMs };
        } catch {
          return { filename: f, mtime: 0 };
        }
      });

      const ip        = getLocalIPv4Address();
      const thumbFile = `thumb_${ts}.jpg`;
      const thumbExists = fs.existsSync(path.join(OUTPUT_DIR, thumbFile));
      const loopFile = `loop_${ts}.gif`;
      const loopExists = fs.existsSync(path.join(OUTPUT_DIR, loopFile));
      const reelFile = findReelFilename(ts, files);

      const cachedSession = getCloudSessions()[ts];
      return {
        id:            ts,
        date:          stripStat.mtime.toISOString(),
        stripFilename: stripFile,
        thumbUrl:      thumbExists
                         ? `http://localhost:${PORT}/photos/${thumbFile}`
                         : `http://localhost:${PORT}/photos/${stripFile}`,
        stripUrl:      `http://localhost:${PORT}/photos/${stripFile}`,
        loopUrl:       loopExists ? `http://localhost:${PORT}/photos/${loopFile}` : null,
        reelUrl:       reelFile ? `http://localhost:${PORT}/photos/${reelFile}` : null,
        shareUrl:      `http://${ip}:${PORT}/share/${ts}`,
        cloudShareUrl: (cachedSession && cachedSession.stripUrl)
                         ? buildCloudViewerUrl(cachedSession)
                         : (cachedSession?.cloudShareUrl || null),
        cloudAssets: cachedSession && hasCloudAssetCache(cachedSession, rawFiles.length, Boolean(reelFile))
          ? {
            stripUrl: cachedSession.stripUrl,
            rawUrls: cachedSession.rawUrls,
            boomerangUrl: cachedSession.boomerangUrl,
            reelUrl: cachedSession.reelUrl || null,
          }
          : null,
        rawShots: rawFiles.sort((a, b) => a.mtime - b.mtime).map(r => ({
          filename: r.filename,
          url: `http://localhost:${PORT}/photos/${r.filename}`,
        })),
      };
    }).sort((a, b) => new Date(b.date) - new Date(a.date));
  });

  ipcMain.handle('delete-session', async (event, sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId !== path.basename(sessionId)) {
      throw new Error('Invalid session ID.');
    }

    const files = fs.readdirSync(OUTPUT_DIR);
    const stripFilename = `strip_${sessionId}.jpg`;
    const stripPath = path.join(OUTPUT_DIR, stripFilename);
    const rawFiles = getRawFilesForSession(sessionId, stripPath);
    const thumbFilename = `thumb_${sessionId}.jpg`;
    const loopFilename = `loop_${sessionId}.gif`;

    const matchingFiles = new Set([
      stripFilename,
      thumbFilename,
      loopFilename,
      ...rawFiles,
      ...files.filter(filename => filename.includes(sessionId))
    ]);

    const deletedFiles = [];
    for (const filename of matchingFiles) {
      const filePath = path.join(OUTPUT_DIR, filename);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
      fs.unlinkSync(filePath);
      deletedFiles.push(filename);
    }
    return { deletedFiles };
  });

  ipcMain.handle('delete-sessions', async (event, sessionIds) => {
    if (!Array.isArray(sessionIds)) {
      throw new Error('Invalid session IDs.');
    }

    const files = fs.readdirSync(OUTPUT_DIR);
    let totalDeleted = 0;

    for (const sessionId of sessionIds) {
      if (typeof sessionId !== 'string' || !sessionId || sessionId !== path.basename(sessionId)) continue;

      const stripFilename = `strip_${sessionId}.jpg`;
      const stripPath = path.join(OUTPUT_DIR, stripFilename);
      const rawFiles = getRawFilesForSession(sessionId, stripPath);
      const thumbFilename = `thumb_${sessionId}.jpg`;
      const loopFilename = `loop_${sessionId}.gif`;

      const matchingFiles = new Set([
        stripFilename,
        thumbFilename,
        loopFilename,
        ...rawFiles,
        ...files.filter(filename => filename.includes(sessionId))
      ]);

      for (const filename of matchingFiles) {
        const filePath = path.join(OUTPUT_DIR, filename);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          try {
            fs.unlinkSync(filePath);
            totalDeleted++;
          } catch (_) {}
        }
      }
    }
    return { success: true, count: totalDeleted };
  });

  // ── get-file-as-dataurl (kept for lightbox fallback) ────────────────────────
  ipcMain.handle('get-file-as-dataurl', async (event, filename) => {
    const safeName = path.basename(filename);
    const filePath = path.join(OUTPUT_DIR, safeName);
    if (!fs.existsSync(filePath)) throw new Error('File not found: ' + safeName);
    const buf = fs.readFileSync(filePath);
    const mime = safeName.endsWith('.png') ? 'image/png' : 'image/jpeg';
    return `data:${mime};base64,${buf.toString('base64')}`;
  });

  // ── get-template-thumbnail: serve any PNG as base64 for template card previews ─
  // Accepts either an absolute path or a bare filename in OUTPUT_DIR / templates subdir
  ipcMain.handle('get-template-thumbnail', async (event, filePath) => {
    // Resolve: if it's an absolute path use it directly, otherwise check output dir
    let resolved = filePath;
    if (!path.isAbsolute(filePath)) {
      const candidate = path.join(OUTPUT_DIR, filePath);
      resolved = fs.existsSync(candidate) ? candidate : path.join(OUTPUT_DIR, 'templates', filePath);
    }
    if (!fs.existsSync(resolved)) return null;
    try {
      const buf = await sharp(resolved)
        .resize(300, null, { withoutEnlargement: true, ...HIGH_QUALITY_RESIZE })
        .png()
        .toBuffer();
      return `data:image/png;base64,${buf.toString('base64')}`;
    } catch { return null; }
  });

  // ── pick-template-file ──────────────────────────────────────────────────────
  ipcMain.handle('pick-template-file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Select a Template PNG',
      filters: [{ name: 'PNG Images', extensions: ['png'] }],
      properties: ['openFile'],
    });
    if (canceled || filePaths.length === 0) return null;
    return filePaths[0];
  });

  function printJpegWithMspaint(jpegPath, printerName) {
    const mspaintPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mspaint.exe');
    return new Promise((resolve, reject) => {
      const args = printerName
        ? ['/pt', jpegPath, printerName]
        : ['/pt', jpegPath];
      execFile(mspaintPath, args, {
        windowsHide: true,
        timeout: 60000,
      }, (error, stdout, stderr) => {
        if (error) {
          return reject(new Error(stderr?.trim() || error.message));
        }
        resolve();
      });
    });
  }

  // ── print-strip ─────────────────────────────────────────────────────────────
  ipcMain.handle('print-strip', async (event, {
    stripFilename,
    copies = 1,
    printerName = null,
    paperType = null,
    printQuality = null,
    stripLayout = null,
    silent = null,
  } = {}) => {
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    } catch {}

    printerName = printerName || config.printerName || null;
    const effectivePaper = paperType || config.paperType || 'matte';
    const effectiveQuality = printQuality || config.printQuality || 'high';
    const effectiveLayout = stripLayout || config.stripLayout || 'dual';
    const isSilent = silent !== null ? Boolean(silent) : (config.silentPrint !== false);

    if (printerName) {
      const printers = await mainWindow.webContents.getPrintersAsync();
      const exactPrinter = printers.find(printer =>
        printer.name === printerName || printer.displayName === printerName
      );
      if (!exactPrinter) {
        throw new Error(`Selected printer is unavailable: ${printerName}`);
      }
      printerName = exactPrinter.name || printerName;
    }

    const safeName   = path.basename(stripFilename);
    const stripPath  = path.join(OUTPUT_DIR, safeName);
    if (!fs.existsSync(stripPath)) throw new Error('Strip file not found: ' + safeName);

    const ts          = safeName.replace(/^strip_/, '').replace(/\.jpg$/, '');
    const printFile   = `print_${ts}.jpg`;
    const printPath   = path.join(OUTPUT_DIR, printFile);
    const printDensity = effectiveQuality === 'high' ? 600 : 300;
    const meta = await sharp(stripPath).metadata();
    const sourceIsLandscape = meta.width > meta.height;
    const isStrip = !sourceIsLandscape && (meta.width / meta.height <= 0.55);
    const canvasW = sourceIsLandscape ? 1800 : 1200;
    const canvasH = sourceIsLandscape ? 1200 : 1800;
    const isLandscape = sourceIsLandscape;
    // 4R paper size
    const pageWidthIn = isLandscape ? 6 : 4;
    const pageHeightIn = isLandscape ? 4 : 6;
    const PRINT_SAFE_INSET_MM = 2.5;
    const inset = Math.round((PRINT_SAFE_INSET_MM / 25.4) * (canvasW / pageWidthIn));
    const contentW = canvasW - inset * 2;
    const contentH = canvasH - inset * 2;

    // Matte Paper Optimization:
    // Matte photo paper absorbs ink and scatters light differently than glossy paper.
    // To ensure rich, punchy contrast and razor-sharp text/lines on matte paper,
    // we apply unsharp masking and fine vibrance calibration.
    let basePipeline = sharp(stripPath);
    if (effectivePaper === 'matte') {
      basePipeline = basePipeline
        .sharpen({ sigma: 1.1, m1: 1.0, m2: 2.0 })
        .modulate({ brightness: 1.02, saturation: 1.06 });
    }
    const processedBuffer = await basePipeline.toBuffer();

    if (sourceIsLandscape) {
      await sharp({
        create: { width: canvasW, height: canvasH, channels: 3, background: { r: 255, g: 255, b: 255 } }
      })
        .composite([{
          input: await sharp(processedBuffer).resize(contentW, contentH, {
            fit: 'contain',
            background: { r: 255, g: 255, b: 255 },
            ...HIGH_QUALITY_RESIZE,
          }).toBuffer(),
          top: inset, left: inset,
        }])
        .withMetadata({ density: printDensity })
        .jpeg(HIGH_QUALITY_JPEG)
        .toFile(printPath);
    } else if (isStrip) {
      // Multi-shot vertical strip (2x6)
      // 'dual': duplicate side-by-side on 1200×1800 4R canvas with a safe inset
      // 'single': single strip placed at left edge on 1200×1800 canvas
      const halfW = Math.floor(contentW / (effectiveLayout === 'single' ? 1 : 2));
      const safeH = contentH;
      const stripBuf = await sharp(processedBuffer)
        .resize(halfW, safeH, {
          fit: 'contain',
          background: { r: 255, g: 255, b: 255 },
          ...HIGH_QUALITY_RESIZE,
        })
        .toBuffer();

      const composites = effectiveLayout === 'single'
        ? [{ input: stripBuf, top: inset, left: inset }]
        : [
            { input: stripBuf, top: inset, left: inset },
            { input: stripBuf, top: inset, left: inset + halfW },
          ];

      await sharp({
        create: { width: canvasW, height: canvasH, channels: 3, background: { r: 255, g: 255, b: 255 } }
      })
        .composite(composites)
        .withMetadata({ density: printDensity })
        .jpeg(HIGH_QUALITY_JPEG)
        .toFile(printPath);
    } else {
      await sharp({
        create: { width: canvasW, height: canvasH, channels: 3, background: { r: 255, g: 255, b: 255 } }
      })
        .composite([{
          input: await sharp(processedBuffer).resize(contentW, contentH, {
            fit: 'contain',
            background: { r: 255, g: 255, b: 255 },
            ...HIGH_QUALITY_RESIZE,
          }).toBuffer(),
          top: inset, left: inset,
        }])
        .withMetadata({ density: printDensity })
        .jpeg(HIGH_QUALITY_JPEG)
        .toFile(printPath);
    }

    // Read image as base64 and write self-contained temp HTML file
    // This avoids Chromium's file:/// URL security restrictions when printing from data URLs
    const imgBuf = fs.readFileSync(printPath);
    const dataUri = `data:image/jpeg;base64,${imgBuf.toString('base64')}`;

    const printHtml = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  @page {
    size: ${pageWidthIn}in ${pageHeightIn}in;
    margin: 0;
  }
  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }
  html, body {
    width: ${pageWidthIn}in;
    height: ${pageHeightIn}in;
    margin: 0;
    padding: 0;
    background: #ffffff;
    overflow: hidden;
  }
  img {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    object-fit: fill;
    display: block;
  }
</style>
</head>
<body>
  <img id="printImage" src="${dataUri}">
</body>
</html>`;

    const tempHtmlPath = path.join(app.getPath('temp'), `borderlens_print_${Date.now()}.html`);
    fs.writeFileSync(tempHtmlPath, printHtml, 'utf8');

    const printWin = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: false,
      },
    });

    try {
      await printWin.loadFile(tempHtmlPath);

      // Ensure the image is fully decoded and rendered before printing
      await printWin.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const img = document.getElementById('printImage');
          if (!img) return resolve();
          if (img.complete) {
            img.decode ? img.decode().then(resolve).catch(resolve) : resolve();
          } else {
            img.onload = () => { img.decode ? img.decode().then(resolve).catch(resolve) : resolve(); };
            img.onerror = () => resolve();
          }
        });
      `);

      await new Promise((resolve, reject) => {
        let printed = 0;
        const doPrint = () => {
          const printOptions = {
            silent: isSilent,
            printBackground: true,
            margins: { marginType: 'none' },
            pageSize: { width: 101600, height: 152400 }, // falls back to A4/Letter
            landscape: isLandscape,
            scaleFactor: 100,
            color: true,
          };
          if (printerName) printOptions.deviceName = printerName;
          console.log('[print] Spooling native page job', {
            printerName: printerName || 'Windows default',
            silent: isSilent,
            copies,
            layout: effectiveLayout,
            source: isLandscape ? 'landscape' : 'portrait',
            printFile,
          });
          printWin.webContents.print(printOptions, (success, errorType) => {
            if (!success) {
              const reason = errorType || 'Printer rejected the print job';
              console.error('[print] Print job failed', { printerName, reason, printFile });
              if (!printerName) {
                return reject(new Error(`Print failed: ${reason}`));
              }
              console.warn('[print] Falling back to Windows image printing');
              printJpegWithMspaint(printPath, printerName)
                .then(() => {
                  printed++;
                  if (printed < copies) return doPrint();
                  resolve();
                })
                .catch(fallbackError => {
                  reject(new Error(`Print failed on ${printerName}: ${reason}. Windows image fallback failed: ${fallbackError.message}`));
                });
              return;
            }
            printed++;
            if (printed < copies) return doPrint();
            resolve();
          });
        };
        doPrint();
      });

      return { printFile, paperType: effectivePaper, printQuality: effectiveQuality, stripLayout: effectiveLayout, isLandscape };
    } finally {
      if (!printWin.isDestroyed()) {
        printWin.destroy();
      }
      try {
        fs.unlinkSync(tempHtmlPath);
      } catch (_) {}
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (activeDslrProcess) {
    killProcessTree(activeDslrProcess);
    activeDslrProcess = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
