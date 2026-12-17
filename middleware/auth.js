const jwt = require('jsonwebtoken');
const Device = require('../models/Device');

async function requireUser(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = payload.userId;
    next();
  } catch (e) {
    res.status(401).json({ error: 'Invalid token' });
  }
}

async function requireDevice(req, res, next) {
  try {
    const key = req.headers['x-device-key'];
    if (!key) return res.status(401).json({ error: 'Missing device key' });
    const device = await Device.findOne({ deviceKey: key });
    if (!device) return res.status(401).json({ error: 'Invalid device key' });
    req.device = device;
    next();
  } catch (e) {
    res.status(500).json({ error: 'Device auth failed' });
  }
}

async function requireActiveDevice(req, res, next) {
  await requireDevice(req, res, () => {
    if (!req.device.active) {
      return res.status(403).json({ error: 'Device paused by owner' });
    }
    next();
  });
}

module.exports = { requireUser, requireDevice, requireActiveDevice };