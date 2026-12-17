const mongoose = require('mongoose');

const PhotoSchema = new mongoose.Schema(
  {
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
    filename: { type: String, required: true },
    mimeType: { type: String, default: 'image/jpeg' },
    sizeBytes: { type: Number },
    takenAt: { type: Date, required: true, index: true },
    gridFsId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Photo', PhotoSchema);
