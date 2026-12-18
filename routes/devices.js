const express = require('express');
const crypto = require('crypto');
const Device = require('../models/Device');
const User = require('../models/User');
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

// Pair a phone with its device name (label) and the owner's account password.
// The device must already be created on the dashboard.
router.post('/pair', async (req, res) => {
  try {
    const label = String(req.body.label || '').trim();
    const password = String(req.body.password || '');
    if (!label || !password) {
      return res.status(400).json({ error: 'Device name and password are required.' });
    }
    const safe = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const devices = await Device.find({ label: new RegExp(`^${safe}$`, 'i') }).sort({ createdAt: 1 });
    if (!devices.length) {
      return res.status(404).json({ error: 'No device with this name. Create it on the dashboard first.' });
    }
    const users = new Map();
    for (const device of devices) {
      const uid = String(device.owner);
      if (!users.has(uid)) users.set(uid, await User.findById(device.owner));
      const user = users.get(uid);
      if (!user) continue;
      const ok = await user.checkPassword(password);
      if (ok) {
        return res.json({
          ok: true,
          deviceKey: device.deviceKey,
          deviceId: String(device._id),
          label: device.label,
          active: device.active,
        });
      }
    }
    return res.status(401).json({ error: 'Wrong device name or password.' });
  } catch (e) {
    res.status(500).json({ error: 'Pairing failed' });
  }
});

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

// Device pushes a live event (call state, camera state, ...).
router.post('/event', requireDevice, async (req, res) => {
  const allowed = ['call.state', 'call.audio', 'camera.state'];
  const type = String(req.body.type || '');
  if (!allowed.includes(type)) return res.status(400).json({ error: 'Unknown event type' });
  broadcastToUser(String(req.device.owner), {
    ...req.body,
    type,
    deviceId: String(req.device._id),
  });
  res.json({ ok: true });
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