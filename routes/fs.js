const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const Device = require('../models/Device');
const { requireUser, requireDevice } = require('../middleware/auth');
const { sendToDevice, queueDeviceCommand, broadcastToUser } = require('../ws/hub');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

// Pending requestId -> { resolve, reject, timer }
const pending = new Map();
// Uploaded files by ticket -> { buffer, filename, mimeType, uploadedAt }
const uploadedFiles = new Map();

const FS_REQUEST_TIMEOUT_MS = 30_000;
const FS_DOWNLOAD_TIMEOUT_MS = 90_000;
const UPLOAD_RETENTION_MS = 10 * 60 * 1000;

function newRequestId() {
  return crypto.randomBytes(12).toString('hex');
}

// Housekeeping: expire stale uploaded files
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of uploadedFiles) {
    if (now - v.uploadedAt.getTime() > UPLOAD_RETENTION_MS) {
      uploadedFiles.delete(k);
    }
  }
}, 60_000);

// ---------- Device side ----------

// Called by the phone when it finishes a request.
router.post('/result', requireDevice, async (req, res) => {
  const { requestId, ok, payload, error } = req.body;
  const entry = pending.get(requestId);
  if (!entry) return res.status(404).json({ error: 'Unknown request id' });

  pending.delete(requestId);
  clearTimeout(entry.timer);

  if (ok) entry.resolve(payload);
  else entry.reject(new Error(error || 'Device error'));

  res.json({ ok: true });
});

// Device uploads a file requested via fs.download.
router.post('/upload', requireDevice, upload.single('file'), async (req, res) => {
  const ticket = req.body.uploadTicket;
  if (!ticket) return res.status(400).json({ error: 'uploadTicket required' });
  if (!req.file) return res.status(400).json({ error: 'file required' });

  uploadedFiles.set(ticket, {
    buffer: req.file.buffer,
    filename: req.file.originalname,
    mimeType: req.file.mimetype,
    uploadedAt: new Date(),
  });

  const entry = pending.get(ticket);
  if (entry) {
    pending.delete(ticket);
    clearTimeout(entry.timer);
    entry.resolve({ ok: true, uploadTicket: ticket, filename: req.file.originalname });
  }

  res.json({ ok: true });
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

router.get('/:deviceId/download', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const path = String(req.query.path || '');
  if (!path) return res.status(400).json({ error: 'path required' });

  try {
    const ticket = newRequestId();
    await requestFromDevice(
      device,
      'fs.download',
      { path, uploadTicket: ticket },
      FS_DOWNLOAD_TIMEOUT_MS
    );
    res.json({ ok: true, uploadTicket: ticket });
  } catch (e) {
    res.status(e.status || 504).json({ error: e.message });
  }
});

router.get('/download-result/:ticket', requireUser, async (req, res) => {
  const f = uploadedFiles.get(req.params.ticket);
  if (!f) return res.status(404).json({ error: 'Not found or expired' });
  res.set('Content-Type', f.mimeType);
  res.set('Content-Disposition', `attachment; filename="${f.filename}"`);
  res.send(f.buffer);
});

const OFFLINE_STALE_MS = 45_000;

function requestFromDevice(device, type, data, timeoutMs) {
  return new Promise((resolve, reject) => {
    const requestId = newRequestId();
    const payload = { type, requestId, ...data };
    const deviceId = String(device._id);
    const sent = sendToDevice(deviceId, payload);

    if (!sent) {
      // The control socket is down. If the phone sent a heartbeat recently,
      // queue the command for the next heartbeat instead of failing at once.
      const lastSeen = device.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
      if (!lastSeen || Date.now() - lastSeen > OFFLINE_STALE_MS) {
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