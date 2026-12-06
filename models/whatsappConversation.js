const mongoose = require('mongoose');

const whatsappConversationSchema = new mongoose.Schema({
  phone: { type: String, required: true, unique: true, index: true }, // normalized, digits-only with country code
  customerName: { type: String, default: '' },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  lastMessageAt: { type: Date, default: Date.now },
  lastMessagePreview: { type: String, default: '' },
  unreadByAdmin: { type: Number, default: 0 },
  // When true, the automated bot stops replying to this phone — an admin is
  // handling it manually from the inbox, until they hand it back.
  isBotPaused: { type: Boolean, default: false },
  // Free-form labels an admin/executive uses to classify a customer, e.g.
  // "ordered", "followup", "lead", "vip". Normalized (trimmed, lowercased).
  tags: { type: [String], default: [] },
  // Private note an admin keeps about this customer (context for follow-ups).
  adminNotes: { type: String, default: '' },
  // Admin explicitly "saved" this number as a contact worth keeping/following up.
  isSaved: { type: Boolean, default: false }
}, { timestamps: true });

whatsappConversationSchema.index({ lastMessageAt: -1 });
whatsappConversationSchema.index({ tags: 1 });
whatsappConversationSchema.index({ isSaved: 1 });

module.exports = mongoose.models.WhatsappConversation || mongoose.model('WhatsappConversation', whatsappConversationSchema);
