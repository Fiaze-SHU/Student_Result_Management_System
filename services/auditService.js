import pool from "../config/db.js";

const safeJson = (value) => {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ value: String(value) });
  }
};

export const logAudit = async ({
  userId,
  actionType,
  tableName,
  recordId = 0,
  oldValue = null,
  newValue = null
}) => {
  if (!userId || !actionType || !tableName) return;

  await pool.execute(
    `INSERT INTO audit_log (user_id, action_type, table_name, record_id, old_value, new_value)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      userId,
      actionType,
      tableName,
      Number(recordId) || 0,
      safeJson(oldValue),
      safeJson(newValue)
    ]
  );
};
