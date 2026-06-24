import pool from "../config/db.js";

const workflowColumns = [
  ["attendance_submitted", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["attendance_locked", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["ct_submitted", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["ct_locked", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["mid_submitted", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["mid_locked", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["lab_performance_submitted", "BOOLEAN NOT NULL DEFAULT FALSE"],
  ["lab_performance_locked", "BOOLEAN NOT NULL DEFAULT FALSE"]
];

let ensured = false;

export const ensureComponentMarkWorkflowColumns = async (executor = pool) => {
  if (ensured) return;

  const [existingColumns] = await executor.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'component_marks'
       AND COLUMN_NAME IN (${workflowColumns.map(() => "?").join(",")})`,
    workflowColumns.map(([column]) => column)
  );

  const existing = new Set(existingColumns.map((row) => row.COLUMN_NAME));
  for (const [column, definition] of workflowColumns) {
    if (!existing.has(column)) {
      await executor.execute(`ALTER TABLE component_marks ADD COLUMN ${column} ${definition}`);
    }
  }

  ensured = true;
};
