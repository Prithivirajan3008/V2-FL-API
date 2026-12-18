const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const CallRecording = require('../models/CallRecording');
const Device = require('../models/Device');
const { requireUser, requireActiveDevice } = require('../middleware/auth');
const { broadcastToUser } = require('../ws/hub');
const { getBucket } = require('../config/gridfs');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 } });

// Use the real audio type. Phones often upload as application/octet-stream,
// so fall back to the file extension.
function audioMime(mimeType, filename) {
  let m = String(mimeType || '');
  if (!m || m === 'application/octet-stream') {
    const ext = String(filename || '').split('.').pop().toLowerCase();
    if (ext === 'wav') m = 'audio/wav';
    else if (ext === 'm4a') m = 'audio/mp4';
    else if (ext === 'mp3') m = 'audio/mpeg';
    else if (ext === 'aac') m = 'audio/aac';
    else if (ext === 'ogg') m = 'audio/ogg';
    else m = 'application/octet-stream';
  }
  return m;
}

// Device uploads finished recording
router.post('/', requireActiveDevice, upload.single('call'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'call file required' });

    const bucket = getBucket();  // reuse GridFS bucket 'photos' or create 'callRecordings'
    const gridFsId = new mongoose.Types.ObjectId();

    const mimeType = audioMime(req.file.mimetype, req.file.originalname);
    const uploadStream = bucket.openUploadStreamWithId(
      gridFsId, req.file.originalname, { contentType: mimeType }
    );
    uploadStream.end(req.file.buffer);

    uploadStream.on('finish', async () => {
      const rec = await CallRecording.create({
        device: req.device._id,
        number: req.body.number,
        filename: req.file.originalname,
        mimeType,
        sizeBytes: req.file.size,
        recordedAt: req.body.recordedAt ? new Date(req.body.recordedAt) : new Date(),
        gridFsId,
      });
      broadcastToUser(String(req.device.owner), {
        type: 'device.callRecording',
        deviceId: String(req.device._id),
        recording: rec.toObject(),
      });
      res.status(201).json({ ok: true, recording: rec });
    });
    uploadStream.on('error', next);
  } catch (e) { next(e); }
});

// Dashboard: list recordings for a device
router.get('/:deviceId', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });
  const rows = await CallRecording.find({ device: device._id })
    .sort({ recordedAt: -1 }).limit(500);
  res.json({ rows });
});

// Dashboard: stream / download a recording
router.get('/file/:recordingId', requireUser, async (req, res) => {
  const rec = await CallRecording.findById(req.params.recordingId).populate('device');
  if (!rec || String(rec.device.owner) !== String(req.userId)) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.set('Content-Type', audioMime(rec.mimeType, rec.filename));
  res.set('Content-Disposition', `attachment; filename="${rec.filename}"`);
  getBucket().openDownloadStream(rec.gridFsId).pipe(res);
});

module.exports = router;