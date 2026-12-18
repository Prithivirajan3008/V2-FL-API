const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const CameraMedia = require('../models/CameraMedia');
const Device = require('../models/Device');
const { requireUser, requireActiveDevice } = require('../middleware/auth');
const { broadcastToUser, sendToDevice, queueDeviceCommand } = require('../ws/hub');
const { getBucket } = require('../config/gridfs');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 300 * 1024 * 1024 },
});

const OFFLINE_STALE_MS = 45_000;
const ALLOWED_COMMANDS = new Set([
  'camera.stream.start',
  'camera.stream.stop',
  'camera.capture',
  'camera.record.start',
  'camera.record.stop',
]);

// ---------- Device side ----------

// Phone uploads a recorded camera video.
router.post('/media', requireActiveDevice, upload.single('media'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'media file required' });
    const bucket = getBucket();
    const gridFsId = new mongoose.Types.ObjectId();
    const uploadStream = bucket.openUploadStreamWithId(
      gridFsId,
      req.file.originalname,
      { contentType: req.file.mimetype || 'video/mp4' }
    );
    uploadStream.end(req.file.buffer);
    uploadStream.on('finish', async () => {
      try {
        const media = await CameraMedia.create({
          device: req.device._id,
          kind: 'video',
          filename: req.file.originalname,
          mimeType: req.file.mimetype || 'video/mp4',
          sizeBytes: req.file.size,
          recordedAt: req.body.recordedAt ? new Date(req.body.recordedAt) : new Date(),
          gridFsId,
        });
        broadcastToUser(String(req.device.owner), {
          type: 'device.camera.media',
          deviceId: String(req.device._id),
          media: media.toObject(),
        });
        res.status(201).json({ ok: true, media });
      } catch (e) {
        next(e);
      }
    });
    uploadStream.on('error', next);
  } catch (e) {
    next(e);
  }
});

// ---------- Dashboard side ----------

// Send a camera command to the phone.
router.post('/:deviceId/command', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Device not found' });
  const type = String(req.body.type || '');
  if (!ALLOWED_COMMANDS.has(type)) return res.status(400).json({ error: 'Unknown camera command' });

  const facing = req.body.facing === 'front' ? 'front' : 'back';
  const payload = { type };
  if (type !== 'camera.stream.stop' && type !== 'camera.record.stop') payload.facing = facing;

  const deviceId = String(device._id);
  const sent = sendToDevice(deviceId, payload);
  if (!sent) {
    const lastSeen = device.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
    if (!lastSeen || Date.now() - lastSeen > OFFLINE_STALE_MS) {
      return res.status(503).json({ error: 'Device is offline. Open the app on the phone and try again.' });
    }
    queueDeviceCommand(deviceId, payload);
  }
  res.json({ ok: true, sent, queued: !sent, type });
});

// List camera videos for a device.
router.get('/media/:deviceId', requireUser, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.deviceId)) return res.status(404).json({ error: 'Not found' });
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });
  const rows = await CameraMedia.find({ device: device._id }).sort({ recordedAt: -1 }).limit(200);
  res.json({ rows });
});

// Stream a camera video.
router.get('/file/:id', requireUser, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const media = await CameraMedia.findById(req.params.id).populate('device');
    if (!media || !media.device || String(media.device.owner) !== String(req.userId)) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.set('Content-Type', media.mimeType || 'video/mp4');
    res.set('Content-Disposition', `inline; filename="${String(media.filename).replace(/\"/g, '')}"`);
    const stream = getBucket().openDownloadStream(media.gridFsId);
    stream.on('error', next);
    stream.pipe(res);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
