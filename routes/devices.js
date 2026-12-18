const express = require('express');
const crypto = require('crypto');
const Device = require('../models/Device');
const LocationPing = require('../models/LocationPing');
const { requireUser, requireDevice, requireActiveDevice } = require('../middleware/auth');
const { broadcastToUser, takePendingDeviceCommands } = require('../ws/hub');

const router = express.Router();

// ---------- Dashboard side ----------

router.post('/', requireUser, async (req, res) => {
  const { label } = req.body;
  if (!label) return res.status(400).json({ error: 'label required' });
  const device = await Device.create({ owner: req.userId, label });
  res.status(201).json({ device });
});

router.get('/', requireUser, async (req, res) => {
  const devices = await Device.find({ owner: req.userId }).sort({ createdAt: -1 });
  res.json({ devices });
});

router.get('/:id', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.id, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });
  res.json({ device });
});

router.patch('/:id/active', requireUser, async (req, res) => {
  const { active } = req.body;
  const device = await Device.findOneAndUpdate(
    { _id: req.params.id, owner: req.userId },
    { active: !!active },
    { new: true }
  );
  if (!device) return res.status(404).json({ error: 'Not found' });
  broadcastToUser(String(req.userId), {
    type: 'device.active.changed',
    deviceId: String(device._id),
    active: device.active,
  });
  res.json({ device });
});

router.delete('/:id', requireUser, async (req, res) => {
  const device = await Device.findOneAndDelete({ _id: req.params.id, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// ---------- Device side ----------

router.post('/heartbeat', requireDevice, async (req, res) => {
  const { model, appVersion, gpsEnabled, internetConnected } = req.body;
  const device = req.device;

  const wasPaired = !!device.pairedAt;
  if (!device.pairedAt) device.pairedAt = new Date();

  device.model = model || device.model;
  device.appVersion = appVersion || device.appVersion;
  device.lastSeenAt = new Date();
  device.lastKnownStatus = {
    gpsEnabled: gpsEnabled ?? device.lastKnownStatus?.gpsEnabled ?? null,
    internetConnected: internetConnected ?? device.lastKnownStatus?.internetConnected ?? null,
    updatedAt: new Date(),
  };
  await device.save();

  if (!wasPaired) {
    broadcastToUser(String(device.owner), { type: 'device.paired', device: device.toObject() });
  } else {
    broadcastToUser(String(device.owner), {
      type: 'device.status',
      deviceId: String(device._id),
      lastKnownStatus: device.lastKnownStatus,
      lastSeenAt: device.lastSeenAt,
    });
  }

  const commands = takePendingDeviceCommands(String(device._id));
  res.json({ ok: true, active: device.active, commands });
});

// ---------- Location ----------

async function storeLocationPings(device, points) {
  if (!points.length) return { inserted: 0, newest: null };

  const allValid = points.every(
    (p) => typeof p.lat === 'number' && typeof p.lng === 'number'
  );
  if (!allValid) {
    const err = new Error('Some points have invalid lat/lng');
    err.status = 400;
    throw err;
  }

  const docs = points.map((p) => {
    const capturedAt = p.capturedAt ? new Date(p.capturedAt) : new Date();
    const fingerprint = crypto
      .createHash('sha1')
      .update(`${device._id}|${p.lat}|${p.lng}|${capturedAt.toISOString()}`)
      .digest('hex');
    return {
      device: device._id,
      lat: p.lat,
      lng: p.lng,
      accuracyMeters: p.accuracyMeters ?? null,
      capturedAt,
      fingerprint,
    };
  });

  let inserted = 0;
  try {
    const result = await LocationPing.insertMany(docs, { ordered: false });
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

  const newest = docs.reduce((a, b) => (a.capturedAt > b.capturedAt ? a : b));
  if (!device.lastLocation?.capturedAt || newest.capturedAt > device.lastLocation.capturedAt) {
    device.lastLocation = {
      lat: newest.lat,
      lng: newest.lng,
      accuracyMeters: newest.accuracyMeters,
      capturedAt: newest.capturedAt,
    };
    device.lastSeenAt = new Date();
    await device.save();
  }

  return { inserted, newest };
}

router.post('/location', requireActiveDevice, async (req, res, next) => {
  try {
    const { inserted } = await storeLocationPings(req.device, [req.body]);
    broadcastToUser(String(req.device.owner), {
      type: 'device.location',
      deviceId: String(req.device._id),
      location: req.device.lastLocation,
    });
    res.status(201).json({ ok: true, inserted });
  } catch (e) {
    next(e);
  }
});

router.post('/location/batch', requireActiveDevice, async (req, res, next) => {
  try {
    const points = Array.isArray(req.body.points) ? req.body.points : [];
    if (!points.length) return res.status(400).json({ error: 'points[] required' });

    const { inserted } = await storeLocationPings(req.device, points);
    broadcastToUser(String(req.device.owner), {
      type: 'device.location',
      deviceId: String(req.device._id),
      location: req.device.lastLocation,
      batchInserted: inserted,
    });
    res.status(201).json({ ok: true, received: points.length, inserted });
  } catch (e) {
    next(e);
  }
});

router.get('/:id/location/history', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.id, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });

  const { from, to, limit } = req.query;
  const query = { device: device._id };
  if (from || to) {
    query.capturedAt = {};
    if (from) query.capturedAt.$gte = new Date(from);
    if (to) query.capturedAt.$lte = new Date(to);
  }

  const n = Math.max(1, Math.min(Number(limit) || 1000, 5000));
  const rows = await LocationPing.find(query).sort({ capturedAt: 1 }).limit(n);
  res.json({ rows });
});

module.exports = router;