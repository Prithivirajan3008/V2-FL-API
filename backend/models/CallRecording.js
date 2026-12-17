const mongoose = require('mongoose');
const CallRecordingSchema = new mongoose.Schema({
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
  number: { type: String },
  filename: { type: String, required: true },
  mimeType: { type: String, default: 'audio/mp4' },
  sizeBytes: { type: Number },
  recordedAt: { type: Date, required: true, index: true },
  gridFsId: { type: mongoose.Schema.Types.ObjectId }, // if you store in GridFS
}, { timestamps: true });
module.exports = mongoose.model('CallRecording', CallRecordingSchema);