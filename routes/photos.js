const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const Photo = require('../models/Photo');
const Device = require('../models/Device');
const { requireUser, requireActiveDevice } = require('../middleware/auth');
const { getBucket } = require('../config/gridfs');
const { broadcastToUser } = require('../ws/hub');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// Device uploads a backed-up photo
router.post('/', requireActiveDevice, upload.single('photo'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'photo file required' });

    const takenAt = req.body.takenAt ? new Date(req.body.takenAt) : new Date();
    const existing = await Photo.findOne({
      device: req.device._id,
      filename: req.file.originalname,
      takenAt,
    });
    if (existing) return res.json({ ok: true, duplicate: true, photo: existing });

    const bucket = getBucket();
    const gridFsId = new mongoose.Types.ObjectId();
    const uploadStream = bucket.openUploadStreamWithId(
      gridFsId,
      req.file.originalname,
      { contentType: req.file.mimetype }
    );
    uploadStream.end(req.file.buffer);

    uploadStream.on('finish', async () => {
      try {
        const photo = await Photo.create({
          device: req.device._id,
          filename: req.file.originalname,
          mimeType: req.file.mimetype,
          sizeBytes: req.file.size,
          takenAt,
          gridFsId,
        });
        broadcastToUser(String(req.device.owner), {
          type: 'device.photo',
          deviceId: String(req.device._id),
          photo: photo.toObject(),
        });
        res.status(201).json({ ok: true, photo });
      } catch (e) {
        next(e);
      }
    });
    uploadStream.on('error', next);
  } catch (e) {
    next(e);
  }
});

// Dashboard: list photos for a device, newest first
router.get('/:deviceId', requireUser, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.deviceId)) {
    return res.status(404).json({ error: 'Not found' });
  }
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 40, 200));
  const rows = await Photo.find({ device: device._id })
    .sort({ takenAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  res.json({ photos: hasMore ? rows.slice(0, limit) : rows, page, limit, hasMore });
});

// Dashboard: stream / download a photo file
router.get('/file/:gridFsId', requireUser, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.gridFsId)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const photo = await Photo.findOne({ gridFsId: req.params.gridFsId }).populate('device');
    if (!photo || !photo.device || String(photo.device.owner) !== String(req.userId)) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.set('Content-Type', photo.mimeType || 'image/jpeg');
    res.set('Content-Disposition', `inline; filename="${photo.filename.replace(/"/g, '')}"`);
    const stream = getBucket().openDownloadStream(photo.gridFsId);
    stream.on('error', next);
    stream.pipe(res);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
