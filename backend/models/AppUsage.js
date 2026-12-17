const mongoose = require('mongoose');
const ItemSchema = new mongoose.Schema({
  packageName: String,
  appName: String,
  foregroundMinutes: Number,
}, { _id: false });

const AppUsageSchema = new mongoose.Schema({
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true, index: true },
  date: { type: String, required: true, index: true }, // YYYY-MM-DD
  items: [ItemSchema],
}, { timestamps: true });
AppUsageSchema.index({ device: 1, date: 1 }, { unique: true });
module.exports = mongoose.model('AppUsage', AppUsageSchema);