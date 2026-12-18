const mongoose = require('mongoose');

const CameraMediaSchema = new mongoose.Schema({
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
  kind: { type: String, enum: ['video'], default: 'video' },
  filename: { type: String, required: true },
  mimeType: { type: String, default: 'video/mp4' },
  sizeBytes: { type: Number },
  recordedAt: { type: Date, required: true, index: true },
  gridFsId: { type: mongoose.Schema.Types.ObjectId, required: true },
}, { timestamps: true });

module.exports = mongoose.model('CameraMedia', CameraMediaSchema);
