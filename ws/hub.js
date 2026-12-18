const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const audioRooms = new Map();

const dashboardClients = new Map(); // userId -> Set<ws>
const deviceClients = new Map();    // deviceId -> ws

function attachWebSocket(server) {
  const wss = new WebSocket.Server({ server, path: '/ws' });

  wss.on('connection', async (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    const deviceKey = url.searchParams.get('deviceKey');

    try {
      if (token) {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        const userId = String(payload.userId);
        ws.userId = userId;
        ws.role = 'dashboard';
        if (!dashboardClients.has(userId)) dashboardClients.set(userId, new Set());
        dashboardClients.get(userId).add(ws);
        ws.send(JSON.stringify({ type: 'hello', role: 'dashboard' }));
      } else if (deviceKey) {
        const Device = require('../models/Device');
        const device = await Device.findOne({ deviceKey });
        if (!device) {
          ws.close(4001, 'Invalid device key');
          return;
        }
        ws.deviceId = String(device._id);
        ws.ownerId = String(device.owner);
        ws.role = 'device';
        deviceClients.set(ws.deviceId, ws);
        ws.send(JSON.stringify({ type: 'hello', role: 'device', active: device.active }));
      } else {
        ws.close(4000, 'Missing token or deviceKey');
        return;
      }
    } catch (e) {
      ws.close(4002, 'Auth failed');
      return;
    }

    ws.on('message', (raw) => {
      try {
        JSON.parse(raw.toString()); // validate; ignore otherwise
      } catch (_) {}
    });

    ws.on('close', () => {
      if (ws.role === 'dashboard' && ws.userId) {
        const set = dashboardClients.get(ws.userId);
        if (set) set.delete(ws);
      } else if (ws.role === 'device' && ws.deviceId) {
        // Only remove the map entry if it still points to this socket.
        if (deviceClients.get(ws.deviceId) === ws) {
          deviceClients.delete(ws.deviceId);
        }
      }
    });
  });

  return wss;
}

function broadcastToUser(userId, payload) {
  const set = dashboardClients.get(String(userId));
  if (!set) return;
  const data = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

function sendToDevice(deviceId, payload) {
  const ws = deviceClients.get(String(deviceId));
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function attachAudioWebSocket(server) {
  const WebSocket = require('ws');
  const audioWss = new WebSocket.Server({ server, path: '/ws/audio' });

  audioWss.on('connection', async (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    const deviceKey = url.searchParams.get('deviceKey');

    if (deviceKey) {
      // Phone is publishing audio
      const Device = require('../models/Device');
      const device = await Device.findOne({ deviceKey });
      if (!device) { ws.close(4001, 'Invalid device key'); return; }

      ws.deviceId = String(device._id);
      ws.role = 'publisher';
      console.log(`[audio] phone connected: ${device.label}`);

      ws.on('message', (data) => {
        // first frame could be JSON metadata {type:'call.meta', number, direction}
        const listeners = audioRooms.get(ws.deviceId);
        if (!listeners) return;
        for (const l of listeners) if (l.readyState === WebSocket.OPEN) l.send(data);
      });

      ws.on('close', () => console.log(`[audio] phone disconnected: ${device.label}`));

    } else if (token) {
      // Dashboard is listening
      const jwt = require('jsonwebtoken');
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      const Device = require('../models/Device');

      // Dashboard must specify which device to listen to
      const deviceId = url.searchParams.get('deviceId');
      if (!deviceId) { ws.close(4003, 'deviceId required'); return; }

      const device = await Device.findOne({ _id: deviceId, owner: payload.userId });
      if (!device) { ws.close(4004, 'Device not found'); return; }

      ws.role = 'listener';
      if (!audioRooms.has(deviceId)) audioRooms.set(deviceId, new Set());
      audioRooms.get(deviceId).add(ws);

      ws.on('close', () => {
        const set = audioRooms.get(deviceId);
        if (set) set.delete(ws);
      });
    } else {
      ws.close(4000, 'Auth required');
    }
  });
}
module.exports = { attachWebSocket, broadcastToUser, sendToDevice, attachAudioWebSocket };