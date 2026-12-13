const WhatsappConversation = require("../../../models/whatsappConversation");
const WhatsappMessage = require("../../../models/whatsappMessage");
const WhatsappOrder = require("../../../models/whatsappOrder");
const whatsappService = require("../../../services/whatsappService");

// @desc    List all WhatsApp conversations, most recently active first.
//          Optional filters: ?tag=followup (by classification label),
//          ?saved=true (only numbers an admin explicitly saved).
// @route   GET /api/admin/whatsapp/conversations
exports.getConversations = async (req, res) => {
  try {
    const { tag, saved, hasCart } = req.query;
    const filter = {};
    if (tag && tag !== "all") filter.tags = tag.trim().toLowerCase();
    if (saved === "true") filter.isSaved = true;

    // Phones with an in-progress WhatsApp order — items added but the order was
    // never completed or cancelled (abandoned-cart style leads).
    const ACTIVE_CART_STATUSES = [
      "awaiting_pincode", "awaiting_name", "awaiting_address",
      "awaiting_payment_method", "awaiting_coupon", "awaiting_location", "pending"
    ];
    const cartPhones = await WhatsappOrder.distinct("whatsappPhone", {
      status: { $in: ACTIVE_CART_STATUSES },
      "items.0": { $exists: true }
    });
    const cartSet = new Set(cartPhones);

    if (hasCart === "true") filter.phone = { $in: cartPhones };

    const conversations = await WhatsappConversation.find(filter)
      .sort({ lastMessageAt: -1 })
      .limit(200)
      .lean();

    conversations.forEach((c) => { c.hasCart = cartSet.has(c.phone); });

    return res.status(200).json({ success: true, data: conversations });
  } catch (error) {
    console.error("Get WhatsApp conversations error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to load conversations" });
  }
};

// Normalizes an incoming tag list: trims, lowercases, drops blanks/overlong
// entries, and de-duplicates. Caps the count so one record can't balloon.
const normalizeTags = (tags) => {
  if (!Array.isArray(tags)) return null;
  const cleaned = tags
    .filter((t) => typeof t === "string")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t && t.length <= 30);
  return [...new Set(cleaned)].slice(0, 20);
};

// @desc    Save/update classification details for a customer: display name,
//          tags (e.g. "ordered", "followup"), a private note, and whether the
//          number is "saved". Any subset of fields may be sent.
// @route   PUT /api/admin/whatsapp/conversations/:phone/details
exports.updateConversationDetails = async (req, res) => {
  try {
    const { phone } = req.params;
    const { customerName, tags, adminNotes, isSaved } = req.body;

    const update = {};
    if (customerName !== undefined) update.customerName = String(customerName).trim();
    if (adminNotes !== undefined) update.adminNotes = String(adminNotes).trim();
    if (isSaved !== undefined) update.isSaved = !!isSaved;
    if (tags !== undefined) {
      const normalized = normalizeTags(tags);
      if (normalized === null) {
        return res.status(400).json({ success: false, message: "tags must be an array of strings" });
      }
      update.tags = normalized;
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update" });
    }

    const conversation = await WhatsappConversation.findOneAndUpdate(
      { phone },
      { $set: update },
      { new: true }
    );
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }

    return res.status(200).json({ success: true, data: conversation });
  } catch (error) {
    console.error("Update WhatsApp conversation details error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to update conversation" });
  }
};

// @desc    Add or remove a single tag without resending the whole list — handy
//          for quick "mark as ordered / followup" buttons in the inbox.
// @route   PUT /api/admin/whatsapp/conversations/:phone/tag
exports.toggleConversationTag = async (req, res) => {
  try {
    const { phone } = req.params;
    const { tag, action } = req.body; // action: "add" | "remove"

    const normalized = typeof tag === "string" ? tag.trim().toLowerCase() : "";
    if (!normalized || normalized.length > 30) {
      return res.status(400).json({ success: false, message: "A valid tag (1–30 chars) is required" });
    }
    if (!["add", "remove"].includes(action)) {
      return res.status(400).json({ success: false, message: "action must be 'add' or 'remove'" });
    }

    const mutation = action === "add"
      ? { $addToSet: { tags: normalized } }
      : { $pull: { tags: normalized } };

    const conversation = await WhatsappConversation.findOneAndUpdate(
      { phone },
      mutation,
      { new: true }
    );
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }

    return res.status(200).json({ success: true, data: conversation });
  } catch (error) {
    console.error("Toggle WhatsApp conversation tag error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to update tag" });
  }
};

// @desc    Full message thread for one conversation; marks it read.
// @route   GET /api/admin/whatsapp/conversations/:phone/messages
exports.getMessages = async (req, res) => {
  try {
    const { phone } = req.params;
    const conversation = await WhatsappConversation.findOne({ phone });
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }

    const messages = await WhatsappMessage.find({ conversation: conversation._id })
      .sort({ createdAt: 1 })
      .lean();

    if (conversation.unreadByAdmin > 0) {
      conversation.unreadByAdmin = 0;
      await conversation.save();
    }

    return res.status(200).json({ success: true, data: { conversation, messages } });
  } catch (error) {
    console.error("Get WhatsApp messages error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to load messages" });
  }
};

// @desc    Admin sends a free-form message — also auto-pauses the bot for
//          this conversation, since an admin is now handling it directly.
// @route   POST /api/admin/whatsapp/conversations/:phone/send
exports.sendMessage = async (req, res) => {
  try {
    const { phone } = req.params;
    const { body } = req.body;
    if (!body || !body.trim()) {
      return res.status(400).json({ success: false, message: "Message body is required" });
    }

    const conversation = await WhatsappConversation.findOne({ phone });
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }

    // whatsappService swallows Graph API errors and resolves { ok: false }
    // rather than throwing — check the actual result so the admin isn't told
    // a failed send succeeded, and sees the real reason from Meta.
    const result = await whatsappService.sendText(phone, body.trim(), "admin");
    if (!result.ok) {
      return res.status(502).json({ success: false, message: `WhatsApp could not send this message: ${result.error}` });
    }

    return res.status(200).json({ success: true, message: "Message sent" });
  } catch (error) {
    console.error("Admin WhatsApp send error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to send message" });
  }
};

// @desc    Explicitly pause/resume the bot for a conversation.
// @route   PUT /api/admin/whatsapp/conversations/:phone/bot-pause
exports.setBotPaused = async (req, res) => {
  try {
    const { phone } = req.params;
    const { paused } = req.body;

    const conversation = await WhatsappConversation.findOneAndUpdate(
      { phone },
      { $set: { isBotPaused: !!paused } },
      { new: true }
    );
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }

    return res.status(200).json({ success: true, data: conversation });
  } catch (error) {
    console.error("Set WhatsApp bot-pause error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to update conversation" });
  }
};

// @desc    List message templates (and their approval status) from Meta.
// @route   GET /api/admin/whatsapp/templates
exports.getTemplates = async (req, res) => {
  try {
    const templates = await whatsappService.listTemplates();
    return res.status(200).json({ success: true, data: templates });
  } catch (error) {
    const metaMessage = error.response?.data?.error?.message;
    console.error("Get WhatsApp templates error:", metaMessage || error.message);
    return res.status(500).json({ success: false, message: metaMessage || "Failed to load templates" });
  }
};

// @desc    Create a new message template — submitted to Meta for approval.
// @route   POST /api/admin/whatsapp/templates
exports.createTemplate = async (req, res) => {
  try {
    const { name, category, language, bodyText, buttons } = req.body;
    if (!name || !category || !language || !bodyText) {
      return res.status(400).json({ success: false, message: "name, category, language and bodyText are all required" });
    }

    let normalizedButtons;
    if (buttons !== undefined) {
      if (!Array.isArray(buttons) || buttons.length > 3) {
        return res.status(400).json({ success: false, message: "buttons must be an array of at most 3" });
      }
      normalizedButtons = buttons.map((b) => {
        if (!["QUICK_REPLY", "URL"].includes(b.type)) {
          throw new Error("Each button's type must be 'QUICK_REPLY' or 'URL'");
        }
        if (!b.text?.trim()) throw new Error("Each button needs text");
        if (b.type === "URL" && !/^https?:\/\//.test(b.url || "")) {
          throw new Error("URL buttons need a valid http(s) URL");
        }
        return b.type === "URL"
          ? { type: "URL", text: b.text.trim(), url: b.url.trim() }
          : { type: "QUICK_REPLY", text: b.text.trim() };
      });
    }

    // Meta requires lowercase, underscore-only template names.
    const normalizedName = name.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");

    const result = await whatsappService.createTemplate({ name: normalizedName, category, language, bodyText, buttons: normalizedButtons });
    return res.status(201).json({ success: true, message: "Template submitted for approval", data: result });
  } catch (error) {
    const metaMessage = error.response?.data?.error?.message;
    console.error("Create WhatsApp template error:", metaMessage || error.message);
    return res.status(400).json({ success: false, message: metaMessage || error.message || "Failed to create template" });
  }
};

// @desc    Send an approved template to a specific conversation.
// @route   POST /api/admin/whatsapp/conversations/:phone/send-template
exports.sendTemplateMessage = async (req, res) => {
  try {
    const { phone } = req.params;
    const { name, language, bodyParams } = req.body;
    if (!name || !language) {
      return res.status(400).json({ success: false, message: "Template name and language are required" });
    }

    const conversation = await WhatsappConversation.findOne({ phone });
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }
    const result = await whatsappService.sendTemplate(phone, name, language, Array.isArray(bodyParams) ? bodyParams : []);
    if (!result.ok) {
      return res.status(502).json({ success: false, message: `WhatsApp could not send this template: ${result.error}` });
    }
    return res.status(200).json({ success: true, message: "Template sent" });
  } catch (error) {
    console.error("Send WhatsApp template error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to send template" });
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// @desc    Send a message (free text or an approved template) to many
//          recipients at once. Runs sequentially with a short delay between
//          sends — Meta rate-limits/flags accounts that fire too fast, and
//          this keeps the admin inbox usable while it runs.
//          Free text only reaches customers inside their 24-hour window
//          (recent WhatsApp contact) — anyone else needs a template, or
//          their send fails silently on Meta's side.
//
//          Recipients can be given directly as `phones`, and/or resolved from
//          classification filters so an admin can message a whole segment in
//          one call: `tags` (any-match), `saved: true`. All sources are merged
//          and de-duplicated.
// @route   POST /api/admin/whatsapp/bulk-send
exports.bulkSend = async (req, res) => {
  try {
    const { phones, mode, body, templateName, templateLanguage, bodyParams, tags, saved } = req.body;

    // Build the recipient set: explicit phones + anyone matching the filters.
    const recipientSet = new Set(
      Array.isArray(phones) ? phones.filter((p) => typeof p === "string" && p.trim()).map((p) => p.trim()) : []
    );

    const segmentFilter = {};
    const normalizedTags = normalizeTags(tags);
    if (normalizedTags && normalizedTags.length) segmentFilter.tags = { $in: normalizedTags };
    if (saved === true) segmentFilter.isSaved = true;

    if (Object.keys(segmentFilter).length) {
      const matched = await WhatsappConversation.find(segmentFilter).select("phone").lean();
      matched.forEach((c) => c.phone && recipientSet.add(c.phone));
    }

    const recipients = [...recipientSet];
    if (!recipients.length) {
      return res.status(400).json({ success: false, message: "At least one recipient is required (phones, tags, or saved)" });
    }
    if (mode === "text" && !body?.trim()) {
      return res.status(400).json({ success: false, message: "Message body is required" });
    }
    if (mode === "template" && (!templateName || !templateLanguage)) {
      return res.status(400).json({ success: false, message: "Template name and language are required" });
    }

    const results = [];
    for (const phone of recipients) {
      try {
        const sendResult = mode === "template"
          ? await whatsappService.sendTemplate(phone, templateName, templateLanguage, Array.isArray(bodyParams) ? bodyParams : [])
          : await whatsappService.sendText(phone, body.trim(), "admin");

        results.push({ phone, success: sendResult.ok, error: sendResult.ok ? undefined : sendResult.error });
      } catch (error) {
        results.push({ phone, success: false, error: error.message });
      }
      await sleep(400); // stay well under Meta's per-second send limits
    }

    const sent = results.filter((r) => r.success).length;
    return res.status(200).json({
      success: true,
      message: `Sent to ${sent}/${recipients.length} recipients`,
      data: results
    });
  } catch (error) {
    console.error("Bulk WhatsApp send error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to send bulk messages" });
  }
};

// @desc    List orders placed via the WhatsApp bot (separate from the main
//          web/app Order collection until payment/COD is confirmed).
// @route   GET /api/admin/whatsapp/orders
exports.getWhatsappOrders = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, parseInt(req.query.limit) || 10);
    const { status } = req.query;

    const filter = status && status !== "all" ? { status } : {};

    const [orders, total] = await Promise.all([
      WhatsappOrder.find(filter)
        .populate("items.product", "name images")
        .populate("user", "name phone email")
        .populate("order", "orderId status")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      WhatsappOrder.countDocuments(filter)
    ]);

    return res.status(200).json({
      success: true,
      orders,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    });
  } catch (error) {
    console.error("Get WhatsApp orders error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to load WhatsApp orders" });
  }
};
