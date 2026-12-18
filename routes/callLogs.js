const express = require('express');
const crypto = require('crypto');
const Device = require('../models/Device');
const CallLog = require('../models/CallLogs');
const { requireUser, requireActiveDevice } = require('../middleware/auth');
const { broadcastToUser } = require('../ws/hub');

const router = express.Router();

// Device pushes a batch of call logs. Idempotent via fingerprint.
router.post('/', requireActiveDevice, async (req, res, next) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'items[] required' });

    const docs = items.map((it) => {
      const capturedAt = it.capturedAt ? new Date(it.capturedAt) : new Date();
      const fingerprint = crypto
        .createHash('sha1')
        .update(`${it.number}|${capturedAt.toISOString()}|${it.kind}|${it.durationSeconds || 0}`)
        .digest('hex');
      return {
        device: req.device._id,
        number: it.number,
        cachedName: it.cachedName ?? null,
        kind: it.kind,
        durationSeconds: it.durationSeconds || 0,
        capturedAt,
        fingerprint,
      };
    });

    let inserted = 0;
    try {
      const result = await CallLog.insertMany(docs, { ordered: false });
      inserted = result.length;
    } catch (e) {
      const isDup =
        (e && e.code === 11000) ||
        (e && e.name === 'MongoBulkWriteError' &&
          Array.isArray(e.writeErrors) &&
          e.writeErrors.every((w) => w.code === 11000));
      if (isDup) {
        inserted = e.insertedDocs ? e.insertedDocs.length : (e.result?.nInserted || 0);
      } else {
        throw e;
      }
    }

    if (inserted > 0) broadcastToUser(String(req.device.owner), {
      type: 'device.callLogs',
      deviceId: String(req.device._id),
      received: items.length,
      inserted,
    });

    res.status(201).json({ ok: true, received: items.length, inserted });
  } catch (e) {
    next(e);
  }
});

// Dashboard: list call logs
router.get('/:deviceId', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });

  const { from, to, kind, limit } = req.query;
  const query = { device: device._id };
  if (from || to) {
    query.capturedAt = {};
    if (from) query.capturedAt.$gte = new Date(from);
    if (to) query.capturedAt.$lte = new Date(to);
  }
  if (kind) query.kind = kind;

  const n = Math.max(1, Math.min(Number(limit) || 200, 2000));
  const rows = await CallLog.find(query).sort({ capturedAt: -1 }).limit(n);
  res.json({ rows });
});

module.exports = router;