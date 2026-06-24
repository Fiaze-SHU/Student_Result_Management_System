import { logAudit } from "../services/auditService.js";

export const auditAction = (actionType, tableName, getRecordId = () => 0) => {
  return async (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = async (payload) => {
      if (payload?.success && req.session?.user?.user_id) {
        try {
          await logAudit({
            userId: req.session.user.user_id,
            actionType,
            tableName,
            recordId: getRecordId(req, payload),
            newValue: { body: req.body, params: req.params }
          });
        } catch {
          // Audit logging should not break the user's completed action.
        }
      }
      return originalJson(payload);
    };
    next();
  };
};
