const mongoose = require('mongoose');

const NotificationLogSchema = new mongoose.Schema(
  {
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
    packageName: { type: String, required: true },
    appName: { type: String, default: '' },
    title: { type: String, default: '' },
    text: { type: String, default: '' },
    postedAt: { type: Date, required: true, index: true },
    fingerprint: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

NotificationLogSchema.index({ device: 1, postedAt: -1 });
NotificationLogSchema.index({ device: 1, fingerprint: 1 }, { unique: true });

module.exports = mongoose.model('NotificationLog', NotificationLogSchema);
