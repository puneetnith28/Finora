const mongoose = require('mongoose');

const order = new mongoose.Schema({
  customer: { type: String, required: true },
  status: { type: String, enum: ['new', 'paid'], default: 'new' },
});

module.exports = mongoose.model('Order', order);
