require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const { connectDB } = require('./config/db');
const { attachWebSocket, attachAudioWebSocket } = require('./ws/hub');


const authRoutes = require('./routes/auth');
const deviceRoutes = require('./routes/devices');
const callLogRoutes = require('./routes/callLogs');
const smsLogRoutes = require('./routes/smsLogs');
const notificationRoutes = require('./routes/notifications');
const fsRoutes = require('./routes/fs');
const cameraRoutes = require('./routes/camera');
const callRecordingRoutes = require('./routes/callRecordings');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(rateLimit({ windowMs: 60 * 1000, max: 600 }));

app.get('/health', (req, res) => res.json({ ok: true }));

// fs first so /:id-style device routes can't shadow it
app.use('/api/devices/fs', fsRoutes);
app.use('/api/devices/camera', cameraRoutes);
app.use('/api/devices/call-logs', callLogRoutes);
app.use('/api/devices/sms-logs', smsLogRoutes);
app.use('/api/devices/notifications', notificationRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/api/devices/call-recordings', callRecordingRoutes);
app.use('/api/photos', require('./routes/photos'));
app.use('/api/app-usage', require('./routes/appUsage'));
app.use('/api/auth', authRoutes);

// Error handler honoring err.status
app.use((err, req, res, next) => {
  console.error(err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: status === 500 ? 'Internal server error' : (err.message || 'Request failed'),
  });
});

const PORT = process.env.PORT || 4000;

connectDB()
  .then(() => {
    const server = http.createServer(app);
    attachWebSocket(server);
    attachAudioWebSocket(server);
    server.listen(PORT, '0.0.0.0', () =>
      console.log(`[server] http+ws listening on :${PORT}`)
    );
  })
  .catch((err) => {
    console.error('[server] DB failed', err);
    process.exit(1);
  });