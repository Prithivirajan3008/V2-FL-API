const mongoose = require('mongoose');
const { GridFSBucket } = require('mongodb');

let bucket;

function getBucket() {
  if (!bucket) {
    bucket = new GridFSBucket(mongoose.connection.db, { bucketName: 'photos' });
  }
  return bucket;
}

module.exports = { getBucket };
