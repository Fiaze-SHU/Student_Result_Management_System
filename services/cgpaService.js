import pool from "../config/db.js";
import { round2 } from "./gradeService.js";

export const calculateSGPA = async (studentId, resultBatchId) => {
  const [rows] = await pool.execute(
    `SELECT rd.grade_point, c.credit
     FROM result_summary rs
     JOIN result_details rd ON rd.result_id = rs.result_id
     JOIN course_offerings co ON co.offering_id = rd.offering_id
     JOIN courses c ON c.course_id = co.course_id
     WHERE rs.student_id = ? AND rs.result_batch_id = ?`,
    [studentId, resultBatchId]
  );

  const totalCredit = rows.reduce((sum, row) => sum + Number(row.credit), 0);
  const totalGradePoints = rows.reduce(
    (sum, row) => sum + Number(row.credit) * Number(row.grade_point),
    0
  );

  return totalCredit ? round2(totalGradePoints / totalCredit) : 0;
};

export const calculateCGPA = async (studentId) => {
  const [rows] = await pool.execute(
    `SELECT rd.grade_point, c.credit
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN result_details rd ON rd.result_id = rs.result_id
     JOIN course_offerings co ON co.offering_id = rd.offering_id
     JOIN courses c ON c.course_id = co.course_id
     WHERE rs.student_id = ?
       AND rb.status IN ('generated', 'pending_chairman_approval', 'approved', 'published')`,
    [studentId]
  );

  const totalCredit = rows.reduce((sum, row) => sum + Number(row.credit), 0);
  const totalGradePoints = rows.reduce(
    (sum, row) => sum + Number(row.credit) * Number(row.grade_point),
    0
  );

  return totalCredit ? round2(totalGradePoints / totalCredit) : 0;
};
