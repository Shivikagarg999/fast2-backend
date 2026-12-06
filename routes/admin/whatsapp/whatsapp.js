const express = require('express');
const router = express.Router();
const { adminAuth } = require('../../../middlewares/adminAuth');
const {
  getConversations,
  getMessages,
  sendMessage,
  setBotPaused,
  getTemplates,
  createTemplate,
  sendTemplateMessage,
  bulkSend,
  getWhatsappOrders,
  updateConversationDetails,
  toggleConversationTag
} = require('../../../controllers/admin/whatsapp/whatsappAdminController');

router.get('/orders', adminAuth, getWhatsappOrders);
router.get('/templates', adminAuth, getTemplates);
router.post('/templates', adminAuth, createTemplate);
router.post('/bulk-send', adminAuth, bulkSend);
router.get('/conversations', adminAuth, getConversations);
router.get('/conversations/:phone/messages', adminAuth, getMessages);
router.post('/conversations/:phone/send', adminAuth, sendMessage);
router.post('/conversations/:phone/send-template', adminAuth, sendTemplateMessage);
router.put('/conversations/:phone/bot-pause', adminAuth, setBotPaused);
router.put('/conversations/:phone/details', adminAuth, updateConversationDetails);
router.put('/conversations/:phone/tag', adminAuth, toggleConversationTag);

module.exports = router;
