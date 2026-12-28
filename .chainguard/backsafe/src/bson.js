// The BSON library that a Mongoose version stores records with.
const { createRequire } = require('node:module');

const libraries = new WeakMap();

// Mongoose 7 and later expose the library. Earlier versions only depend on it, and
// version 5 provides it as a class.
function rememberBson(mongoose, mongooseFile) {
  if (mongoose.mongo.BSON) return;
  const library = createRequire(mongooseFile)('bson');
  libraries.set(mongoose, typeof library === 'function' ? new library() : library);
}

const bsonOf = ({ base }) => base.mongo.BSON ?? libraries.get(base);

module.exports = { bsonOf, rememberBson };
