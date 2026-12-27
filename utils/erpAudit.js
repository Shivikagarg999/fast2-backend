const ErpAuditLog = require('../models/erpAuditLog');
const { ownerScope, actor } = require('../controllers/erp/procurement/context');

async function logErpAudit({ ctx, req, module, entity, entityId = '', entryNo = '', action, label = '', details = null }) {
  try {
    if (!ctx || !module || !entity || !action) return null;
    return await ErpAuditLog.create({
      ...ownerScope(ctx),
      module,
      entity,
      entityId: String(entityId || ''),
      entryNo: String(entryNo || ''),
      action,
      label: String(label || ''),
      details,
      actor: req ? actor(req) : {},
    });
  } catch (err) {
    console.error('[ERP Audit] logErpAudit error:', err.message);
    return null;
  }
}

module.exports = { logErpAudit };
