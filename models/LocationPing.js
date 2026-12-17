const mongoose = require('mongoose');

const LocationPingSchema = new mongoose.Schema(
  {
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracyMeters: { type: Number },
    capturedAt: { type: Date, required: true, index: true },
    fingerprint: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

LocationPingSchema.index({ device: 1, capturedAt: -1 });
LocationPingSchema.index({ device: 1, fingerprint: 1 }, { unique: true });

module.exports = mongoose.model('LocationPing', LocationPingSchema);