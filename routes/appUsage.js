// backend/routes/appUsage.js
const express = require('express');
const crypto = require('crypto');
const AppUsage = require('../models/AppUsage');
const Device = require('../models/Device');
const { requireUser, requireActiveDevice } = require('../middleware/auth');
const { broadcastToUser } = require('../ws/hub');
const router = express.Router();

router.post('/', requireActiveDevice, async (req, res) => {
  const { date, items } = req.body;
  if (!date || !Array.isArray(items)) return res.status(400).json({ error: 'date, items[] required' });
  await AppUsage.findOneAndUpdate(
    { device: req.device._id, date },
    { $set: { items } },
    { upsert: true }
  );
  broadcastToUser(String(req.device.owner), {
    type: 'device.appUsage',
    deviceId: String(req.device._id),
    date,
  });
  res.status(201).json({ ok: true });
});

router.get('/:deviceId', requireUser, async (req, res) => {
  const device = await Device.findOne({ _id: req.params.deviceId, owner: req.userId });
  if (!device) return res.status(404).json({ error: 'Not found' });
  const { date } = req.query;
  const doc = await AppUsage.findOne({ device: device._id, date });
  res.json({ rows: doc?.items || [] });
});
module.exports = router;