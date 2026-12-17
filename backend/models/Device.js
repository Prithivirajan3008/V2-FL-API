const mongoose = require('mongoose');
const crypto = require('crypto');

const DeviceSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    label: { type: String, required: true },
    deviceKey: {
      type: String,
      required: true,
      unique: true,
      default: () => crypto.randomBytes(24).toString('hex'),
    },
    platform: { type: String, default: 'android' },
    model: { type: String },
    appVersion: { type: String },
    pairedAt: { type: Date },
    lastSeenAt: { type: Date },
    active: { type: Boolean, default: true },
    lastKnownStatus: {
      gpsEnabled: { type: Boolean, default: null },
      internetConnected: { type: Boolean, default: null },
      updatedAt: { type: Date },
    },
    lastLocation: {
      lat: { type: Number },
      lng: { type: Number },
      accuracyMeters: { type: Number },
      capturedAt: { type: Date },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Device', DeviceSchema);