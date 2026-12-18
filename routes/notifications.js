const express = require('express');
const crypto = require('crypto');
const Device = require('../models/Device');
const NotificationLog = require('../models/NotificationLog');
const { requireUser, requireActiveDevice } = require('../middleware/auth');
const { broadcastToUser } = require('../ws/hub');

const router = express.Router();

// Device pushes a batch of phone notifications. Duplicates are ignored.
router.post('/', requireActiveDevice, async (req, res, next) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'items[] required' });

    const docs = [];
    for (const it of items) {
      const packageName = String(it.packageName || '').trim();
      if (!packageName || packageName === 'com.familylocator.app') continue;
      const postedAt = it.postedAt ? new Date(it.postedAt) : new Date();
      if (Number.isNaN(postedAt.getTime())) continue;
      const title = String(it.title || '').slice(0, 300);
      const text = String(it.text || '').slice(0, 1500);
      const appName = String(it.appName || packageName).slice(0, 120);
      const fingerprint = crypto
        .createHash('sha1')
        .update(`${packageName}|${postedAt.toISOString()}|${title}|${text}`)
        .digest('hex');
      docs.push({
        device: req.device._id,
        packageName,
        appName,
        title,
        text,
        postedAt,
        fingerprint,
      });
    }
    if (!docs.length) return res.status(400).json({ error: 'No valid notification items' });

    let inserted = 0;
    const insertedDocs = [];
    try {
      const result = await NotificationLog.insertMany(docs, { ordered: false });
      inserted = result.length;
      insertedDocs.push(...result);
    } catch (e) {
      const isDup =
        (e && e.code === 11000) ||
        (e && e.name === 'MongoBulkWriteError' &&
          Array.isArray(e.writeErrors) &&
          e.writeErrors.every((w) => w.code === 11000));
      if (isDup) {
        insertedDocs.push(...(e.insertedDocs || []));
        inserted = insertedDocs.length;
      } else {
        throw e;
      }
    }

    if (inserted > 0) {
      broadcastToUser(String(req.device.owner), {
        type: 'device.notifications',
        deviceId: String(req.device._id),
        received: docs.length,
        inserted,
        notifications: insertedDocs.map((d) => d.toObject()),
      });
    }

    res.status(201).json({ ok: true, received: docs.length, inserted });
  } catch (e) {
    next(e);
  }
});

// Dashboard: list notifications for a device, newest first.
router.get('/:deviceId', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });

  const { app, q, limit } = req.query;
  const query = { device: device._id };
  if (app) query.packageName = String(app);
  if (q) {
    const safe = String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(safe, 'i');
    query.$or = [{ title: rx }, { text: rx }, { appName: rx }, { packageName: rx }];
  }
  const n = Math.max(1, Math.min(Number(limit) || 200, 500));
  const rows = await NotificationLog.find(query).sort({ postedAt: -1 }).limit(n);
  res.json({ rows });
});

module.exports = router;
