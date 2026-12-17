const mongoose = require('mongoose');

const CallLogSchema = new mongoose.Schema(
  {
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
    number: { type: String, required: true },
    cachedName: { type: String },
    kind: { type: String, required: true }, // incoming | outgoing | missed | rejected | unknown
    durationSeconds: { type: Number, default: 0 },
    capturedAt: { type: Date, required: true, index: true },
    fingerprint: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

CallLogSchema.index({ device: 1, capturedAt: -1 });
CallLogSchema.index({ device: 1, fingerprint: 1 }, { unique: true });

module.exports = mongoose.model('CallLog', CallLogSchema);