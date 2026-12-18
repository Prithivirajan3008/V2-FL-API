const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const Device = require('../models/Device');
const { requireUser, requireDevice } = require('../middleware/auth');
const { sendToDevice, queueDeviceCommand, broadcastToUser } = require('../ws/hub');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

// Pending fs.list requestId -> { resolve, reject, timer }
const pending = new Map();
// Download tickets. Files are written to temp files in chunks.
const downloads = new Map();
// fs.download requestId -> ticket (to mark errors reported by the phone)
const downloadRequests = new Map();

const FS_REQUEST_TIMEOUT_MS = 30_000;
const OFFLINE_STALE_MS = 45_000;
const DOWNLOAD_RETENTION_MS = 30 * 60 * 1000;
const CHUNK_SIZE = 512 * 1024;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

function newRequestId() {
  return crypto.randomBytes(12).toString('hex');
}

function safeName(p) {
  const base = String(p || 'file').split(/[\\/]/).pop() || 'file';
  return base.replace(/["\r\n]/g, '');
}

function mimeForName(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    mp4: 'video/mp4', mkv: 'video/x-matroska', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac',
    pdf: 'application/pdf', txt: 'text/plain', json: 'application/json', zip: 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

function isStale(device) {
  const lastSeen = device.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
  return !lastSeen || Date.now() - lastSeen > OFFLINE_STALE_MS;
}

function publicStatus(t) {
  return {
    ok: true,
    ticket: t.ticket,
    status: t.status,
    ready: t.status === 'ready',
    filename: t.filename,
    mimeType: t.mimeType,
    totalSize: t.totalSize || 0,
    received: t.received || 0,
    error: t.error || null,
  };
}

function broadcastDownload(ownerId, t, extra = {}) {
  broadcastToUser(String(ownerId), {
    type: t.status === 'ready' ? 'fs.download.ready' : 'fs.download.progress',
    deviceId: t.deviceId,
    ticket: t.ticket,
    status: t.status,
    filename: t.filename,
    received: t.received || 0,
    totalSize: t.totalSize || 0,
    error: t.error || null,
    ...extra,
  });
}

function finishDownload(t, error) {
  if (error) {
    t.status = 'error';
    t.error = String(error);
    try { if (t.tempPath) fs.unlinkSync(t.tempPath); } catch (_) {}
    t.tempPath = null;
  } else {
    t.status = 'ready';
  }
  t.updatedAt = Date.now();
  broadcastDownload(t.ownerId, t);
}

// Housekeeping: expire stale tickets and temp files
setInterval(() => {
  const now = Date.now();
  for (const [ticket, t] of downloads) {
    if (now - (t.updatedAt || t.createdAt) > DOWNLOAD_RETENTION_MS) {
      try { if (t.tempPath) fs.unlinkSync(t.tempPath); } catch (_) {}
      downloads.delete(ticket);
    }
  }
  for (const [requestId, v] of downloadRequests) {
    if (now - v.at > DOWNLOAD_RETENTION_MS) downloadRequests.delete(requestId);
  }
}, 60_000);

// ---------- Device side ----------

// Start a chunked upload for a ticket created by GET /:deviceId/download.
router.post('/upload/init', requireDevice, (req, res) => {
  const ticket = String(req.body.uploadTicket || '');
  const t = downloads.get(ticket);
  if (!t) return res.status(404).json({ error: 'Unknown or expired upload ticket' });
  if (String(t.deviceId) !== String(req.device._id)) {
    return res.status(403).json({ error: 'Ticket belongs to another device' });
  }
  if (t.status === 'ready') return res.json({ ok: true, ...publicStatus(t) });

  const total = Math.max(0, Number(req.body.totalSize) || 0);
  if (total > MAX_DOWNLOAD_BYTES) return res.status(413).json({ error: 'File is too large (max 2 GB)' });
  const filename = safeName(req.body.filename || t.filename);
  const tempPath = path.join(os.tmpdir(), `fl-dl-${ticket}`);
  try {
    fs.closeSync(fs.openSync(tempPath, 'w'));
  } catch (e) {
    return res.status(500).json({ error: 'Could not create temp file' });
  }
  t.tempPath = tempPath;
  t.filename = filename;
  t.mimeType = req.body.mimeType || mimeForName(filename);
  t.totalSize = total;
  t.received = 0;
  t.status = 'uploading';
  t.error = null;
  t.updatedAt = Date.now();
  broadcastDownload(t.ownerId, t);
  res.json({ ok: true, ...publicStatus(t), chunkSize: CHUNK_SIZE });
});

// Append one raw binary chunk. Send ?final=1 on the last chunk.
router.post(
  '/upload/chunk',
  requireDevice,
  express.raw({ type: '*/*', limit: CHUNK_SIZE + 1024 * 1024 }),
  (req, res) => {
    const ticket = String(req.query.ticket || '');
    const t = downloads.get(ticket);
    if (!t) return res.status(404).json({ error: 'Unknown or expired upload ticket' });
    if (String(t.deviceId) !== String(req.device._id)) {
      return res.status(403).json({ error: 'Ticket belongs to another device' });
    }
    if (t.status === 'ready') return res.json({ ok: true, ...publicStatus(t) });
    if (t.status === 'error') return res.status(409).json({ error: t.error });
    if (!t.tempPath) return res.status(409).json({ error: 'Call upload/init first' });
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      fs.appendFileSync(t.tempPath, buf);
    } catch (e) {
      finishDownload(t, 'Could not write file chunk');
      return res.status(500).json({ error: 'Could not write file chunk' });
    }
    t.received = (t.received || 0) + buf.length;
    t.updatedAt = Date.now();
    const isFinal = String(req.query.final || '') === '1' ||
      (t.totalSize > 0 && t.received >= t.totalSize);
    if (isFinal) finishDownload(t);
    else broadcastDownload(t.ownerId, t);
    res.json({ ok: true, ...publicStatus(t) });
  }
);

// Legacy single-request upload. Kept for older app builds.
router.post('/upload', requireDevice, upload.single('file'), async (req, res) => {
  const ticket = req.body.uploadTicket;
  if (!ticket) return res.status(400).json({ error: 'uploadTicket required' });
  if (!req.file) return res.status(400).json({ error: 'file required' });

  let t = downloads.get(ticket);
  if (!t) {
    t = {
      ticket,
      deviceId: String(req.device._id),
      ownerId: String(req.device.owner),
      status: 'uploading',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    downloads.set(ticket, t);
  }
  try {
    const tempPath = path.join(os.tmpdir(), `fl-dl-${ticket}`);
    fs.writeFileSync(tempPath, req.file.buffer);
    t.tempPath = tempPath;
    t.filename = safeName(req.file.originalname || t.filename);
    t.mimeType = req.file.mimetype || mimeForName(t.filename);
    t.totalSize = req.file.size;
    t.received = req.file.size;
    finishDownload(t);
  } catch (e) {
    finishDownload(t, 'Could not save uploaded file');
  }
  res.json({ ok: true });
});

// Called by the phone when a request fails or finishes without an upload.
router.post('/result', requireDevice, async (req, res) => {
  const { requestId, ok, payload, error } = req.body || {};
  const entry = pending.get(requestId);
  if (entry) {
    pending.delete(requestId);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(payload);
    else entry.reject(new Error(error || 'Device error'));
    return res.json({ ok: true });
  }
  const ticket = downloadRequests.get(requestId);
  if (ticket) {
    downloadRequests.delete(requestId);
    const t = downloads.get(ticket);
    if (t && !ok && t.status !== 'ready') finishDownload(t, error || 'Device error');
    return res.json({ ok: true });
  }
  res.status(404).json({ error: 'Unknown request id' });
});

// ---------- Dashboard side ----------

router.post('/:deviceId/list', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const path = String(req.body.path || '/storage/emulated/0');
  try {
    const result = await requestFromDevice(device, 'fs.list', { path }, FS_REQUEST_TIMEOUT_MS);
    res.json(result);
  } catch (e) {
    res.status(e.status || 504).json({ error: e.message });
  }
});

// Start a file transfer. Returns at once with a ticket. The phone then uploads
// the file in chunks. Poll /download-status/:ticket or listen on the live socket.
router.get('/:deviceId/download', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const filePath = String(req.query.path || '');
  if (!filePath) return res.status(400).json({ error: 'path required' });

  const deviceId = String(device._id);
  const requestId = newRequestId();
  const ticket = newRequestId();
  const t = {
    ticket,
    deviceId,
    ownerId: String(device.owner),
    status: 'pending',
    filename: safeName(filePath),
    mimeType: mimeForName(filePath),
    totalSize: 0,
    received: 0,
    tempPath: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  downloads.set(ticket, t);

  const payload = { type: 'fs.download', requestId, path: filePath, uploadTicket: ticket };
  const sent = sendToDevice(deviceId, payload);
  if (!sent) {
    if (isStale(device)) {
      downloads.delete(ticket);
      return res.status(503).json({ error: 'Device is offline. Open the app on the phone and try again.' });
    }
    queueDeviceCommand(deviceId, payload);
  }
  downloadRequests.set(requestId, { ticket, at: Date.now() });
  broadcastToUser(String(device.owner), {
    type: 'fs.request.sent',
    deviceId,
    requestId,
    ticket,
    kind: 'fs.download',
  });
  res.json({ ok: true, uploadTicket: ticket, queued: !sent, status: 'pending' });
});

router.get('/download-status/:ticket', requireUser, (req, res) => {
  const t = downloads.get(req.params.ticket);
  if (!t || String(t.ownerId) !== String(req.userId)) {
    return res.status(404).json({ error: 'Not found or expired' });
  }
  res.json(publicStatus(t));
});

function requireUserOrQueryToken(req, res, next) {
  if (req.headers.authorization) return requireUser(req, res, next);
  try {
    const token = String(req.query.token || '');
    if (!token) return res.status(401).json({ error: 'Missing token' });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = payload.userId;
    next();
  } catch (_) {
    res.status(401).json({ error: 'Invalid token' });
  }
}

router.get('/download-result/:ticket', requireUserOrQueryToken, (req, res) => {
  const t = downloads.get(req.params.ticket);
  if (!t || String(t.ownerId) !== String(req.userId)) {
    return res.status(404).json({ error: 'Not found or expired' });
  }
  if (t.status === 'error') return res.status(502).json({ error: t.error || 'Transfer failed' });
  if (t.status !== 'ready' || !t.tempPath || !fs.existsSync(t.tempPath)) {
    return res.status(409).json({ error: 'File is not ready yet' });
  }
  const filename = safeName(t.filename || 'file');
  res.set('Content-Type', t.mimeType || 'application/octet-stream');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.set('Content-Length', String(fs.statSync(t.tempPath).size));
  const stream = fs.createReadStream(t.tempPath);
  stream.on('error', () => { try { res.end(); } catch (_) {} });
  stream.pipe(res);
});

function requestFromDevice(device, type, data, timeoutMs) {
  return new Promise((resolve, reject) => {
    const requestId = newRequestId();
    const payload = { type, requestId, ...data };
    const deviceId = String(device._id);
    const sent = sendToDevice(deviceId, payload);

    if (!sent) {
      if (isStale(device)) {
        const err = new Error('Device is offline. Open the app on the phone and try again.');
        err.status = 503;
        reject(err);
        return;
      }
    }

    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`Device timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    pending.set(requestId, { resolve, reject, timer });

    if (!sent) queueDeviceCommand(deviceId, payload);

    broadcastToUser(String(device.owner), {
      type: 'fs.request.sent',
      deviceId,
      requestId,
      kind: type,
    });
  });
}

module.exports = router;
