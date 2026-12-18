const WebSocket = require('ws');
const jwt = require('jsonwebtoken');

const audioRooms = new Map();          // deviceId -> Set<ws> (audio listeners)
const dashboardClients = new Map();    // userId -> Set<ws>
const deviceClients = new Map();       // deviceId -> ws
const pendingDeviceCommands = new Map(); // deviceId -> [payload]
const cameraRooms = new Map();         // deviceId -> Set<ws> (camera listeners)
const cameraPublishers = new Map();    // deviceId -> ws (phone camera stream)

function queueDeviceCommand(deviceId, payload) {
  const id = String(deviceId);
  if (sendToDevice(id, payload)) return true;
  if (!pendingDeviceCommands.has(id)) pendingDeviceCommands.set(id, []);
  const q = pendingDeviceCommands.get(id);
  if (q.length < 50) q.push(payload);
  return false;
}

function takePendingDeviceCommands(deviceId) {
  const id = String(deviceId);
  const q = pendingDeviceCommands.get(id);
  if (!q || !q.length) return [];
  pendingDeviceCommands.delete(id);
  return q;
}

function broadcastToUser(userId, payload) {
  const set = dashboardClients.get(String(userId));
  if (!set) return;
  const data = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(data);
      } catch (_) {}
    }
  }
}

function sendToDevice(deviceId, payload) {
  const ws = deviceClients.get(String(deviceId));
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (_) {
      return false;
    }
  }
  return false;
}

function attachWebSocket(server) {
  const Device = require('../models/Device');

  const wss = new WebSocket.Server({ noServer: true });
  const audioWss = new WebSocket.Server({ noServer: true });
  const cameraWss = new WebSocket.Server({ noServer: true });

  // One upgrade handler for all socket paths. Two servers with `path`
  // options on the same HTTP server fight and reject /ws/audio.
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (_) {
      socket.destroy();
      return;
    }
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else if (pathname === '/ws/audio') {
      audioWss.handleUpgrade(req, socket, head, (ws) => audioWss.emit('connection', ws, req));
    } else if (pathname === '/ws/camera') {
      cameraWss.handleUpgrade(req, socket, head, (ws) => cameraWss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });

  // ---------- /ws : control channel (dashboard + phone) ----------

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
        // Deliver anything queued while the socket was down.
        const queued = takePendingDeviceCommands(ws.deviceId);
        for (const cmd of queued) {
          try {
            ws.send(JSON.stringify(cmd));
          } catch (_) {}
        }
      } else {
        ws.close(4000, 'Missing token or deviceKey');
        return;
      }
    } catch (e) {
      ws.close(4002, 'Auth failed');
      return;
    }

    ws.on('error', () => {});
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        // Phone events (call state, camera state) go straight to the owner's dashboards.
        if (ws.role === 'device' && msg && typeof msg.type === 'string') {
          const allowed = ['call.state', 'call.audio', 'camera.state', 'device.event'];
          if (allowed.includes(msg.type)) {
            broadcastToUser(ws.ownerId, { ...msg, deviceId: ws.deviceId });
          }
        }
      } catch (_) {}
    });

    ws.on('close', () => {
      if (ws.role === 'dashboard' && ws.userId) {
        const set = dashboardClients.get(ws.userId);
        if (set) set.delete(ws);
      } else if (ws.role === 'device' && ws.deviceId) {
        if (deviceClients.get(ws.deviceId) === ws) {
          deviceClients.delete(ws.deviceId);
        }
      }
    });
  });

  // ---------- /ws/audio : live mic + call audio ----------

  audioWss.on('connection', async (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    const deviceKey = url.searchParams.get('deviceKey');

    if (deviceKey) {
      // Phone is publishing audio
      try {
        const device = await Device.findOne({ deviceKey });
        if (!device) {
          ws.close(4001, 'Invalid device key');
          return;
        }
        ws.deviceId = String(device._id);
        ws.role = 'publisher';
        console.log(`[audio] phone connected: ${device.label}`);

        ws.on('error', () => {});
        ws.on('message', (data) => {
          const listeners = audioRooms.get(ws.deviceId);
          if (!listeners) return;
          for (const l of listeners) {
            if (l.readyState === WebSocket.OPEN) {
              try {
                l.send(data);
              } catch (_) {}
            }
          }
        });
        ws.on('close', () => console.log(`[audio] phone disconnected: ${device.label}`));
      } catch (_) {
        ws.close(1011, 'Server error');
      }
    } else if (token) {
      // Dashboard is listening
      let deviceId;
      try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        deviceId = url.searchParams.get('deviceId');
        if (!deviceId) {
          ws.close(4003, 'deviceId required');
          return;
        }
        const device = await Device.findOne({ _id: deviceId, owner: payload.userId });
        if (!device) {
          ws.close(4004, 'Device not found');
          return;
        }
      } catch (_) {
        ws.close(4002, 'Auth failed');
        return;
      }

      ws.role = 'listener';
      if (!audioRooms.has(deviceId)) audioRooms.set(deviceId, new Set());
      audioRooms.get(deviceId).add(ws);
      // Manual listening asks the phone to start its microphone. Call-only
      // listeners pass mic=0 and do not turn the microphone on.
      const wantMic = url.searchParams.get('mic') !== '0';
      ws.wantMic = wantMic;
      if (wantMic) queueDeviceCommand(deviceId, { type: 'mic.start' });
      ws.send(JSON.stringify({ type: 'audio.ready' }));

      ws.on('error', () => {});
      ws.on('close', () => {
        const set = audioRooms.get(deviceId);
        if (set) set.delete(ws);
        if (!set || set.size === 0) {
          audioRooms.delete(deviceId);
          sendToDevice(deviceId, { type: 'mic.stop' });
        } else {
          // Keep the phone mic on only while at least one listener wants it.
          const stillWantsMic = [...set].some((l) => l.wantMic);
          if (ws.wantMic && !stillWantsMic) sendToDevice(deviceId, { type: 'mic.stop' });
        }
      });
    } else {
      ws.close(4000, 'Auth required');
    }
  });

  // ---------- /ws/camera : live camera frames (phone -> dashboard) ----------

  cameraWss.on('connection', async (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    const deviceKey = url.searchParams.get('deviceKey');
    const facing = url.searchParams.get('facing') === 'front' ? 'front' : 'back';

    if (deviceKey) {
      let device;
      try {
        device = await Device.findOne({ deviceKey });
      } catch (_) {
        ws.close(1011, 'Server error');
        return;
      }
      if (!device) {
        ws.close(4001, 'Invalid device key');
        return;
      }
      const deviceId = String(device._id);
      const ownerId = String(device.owner);
      const old = cameraPublishers.get(deviceId);
      if (old && old !== ws) {
        try { old.close(1000, 'replaced'); } catch (_) {}
      }
      ws.deviceId = deviceId;
      ws.ownerId = ownerId;
      ws.role = 'camera-publisher';
      ws.facing = facing;
      cameraPublishers.set(deviceId, ws);
      broadcastToUser(ownerId, {
        type: 'camera.state',
        deviceId,
        streaming: true,
        facing,
        recording: false,
      });

      ws.on('error', () => {});
      ws.on('message', (data, isBinary) => {
        const listeners = cameraRooms.get(deviceId);
        if (!listeners) return;
        for (const l of listeners) {
          if (l.readyState === WebSocket.OPEN) {
            try { l.send(data, { binary: !!isBinary }); } catch (_) {}
          }
        }
      });
      ws.on('close', () => {
        if (cameraPublishers.get(deviceId) === ws) {
          cameraPublishers.delete(deviceId);
          broadcastToUser(ownerId, {
            type: 'camera.state',
            deviceId,
            streaming: false,
            facing: null,
            recording: false,
          });
        }
      });
    } else if (token) {
      let deviceId;
      try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        deviceId = url.searchParams.get('deviceId');
        if (!deviceId) {
          ws.close(4003, 'deviceId required');
          return;
        }
        const device = await Device.findOne({ _id: deviceId, owner: payload.userId });
        if (!device) {
          ws.close(4004, 'Device not found');
          return;
        }
      } catch (_) {
        ws.close(4002, 'Auth failed');
        return;
      }
      ws.deviceId = deviceId;
      ws.role = 'camera-listener';
      if (!cameraRooms.has(deviceId)) cameraRooms.set(deviceId, new Set());
      cameraRooms.get(deviceId).add(ws);
      const pub = cameraPublishers.get(deviceId);
      ws.send(JSON.stringify({
        type: 'camera.state',
        deviceId,
        streaming: !!pub,
        facing: pub ? pub.facing : null,
      }));
      ws.on('error', () => {});
      ws.on('close', () => {
        const set = cameraRooms.get(deviceId);
        if (set) set.delete(ws);
        if (!set || set.size === 0) cameraRooms.delete(deviceId);
      });
    } else {
      ws.close(4000, 'Auth required');
    }
  });

  return wss;
}

// Kept for compatibility: /ws/audio is now attached inside attachWebSocket.
function attachAudioWebSocket() {}

module.exports = {
  attachWebSocket,
  attachAudioWebSocket,
  broadcastToUser,
  sendToDevice,
  queueDeviceCommand,
  takePendingDeviceCommands,
};
