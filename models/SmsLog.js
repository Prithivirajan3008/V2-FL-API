const mongoose = require('mongoose');

const SmsLogSchema = new mongoose.Schema(
  {
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
    address: { type: String, required: true },
    body: { type: String, required: true },
    kind: { type: String, required: true }, // inbox | sent
    capturedAt: { type: Date, required: true, index: true },
    fingerprint: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

SmsLogSchema.index({ device: 1, capturedAt: -1 });
SmsLogSchema.index({ device: 1, fingerprint: 1 }, { unique: true });

module.exports = mongoose.model('SmsLog', SmsLogSchema);