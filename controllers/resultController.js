import pool from "../config/db.js";

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data
  });
};

// When admin opens result batches, this backend lists generated and published result batches.
export const listResultBatches = async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT rb.*, bs.semester, b.batch_name, b.session, d.department_code
       FROM result_batch rb
       JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       ORDER BY rb.generated_at DESC`
    );
    return send(res, 200, true, "Result batches loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When admin opens a result batch, this backend loads student summaries and course details.
export const resultBatchDetails = async (req, res) => {
  try {
    const { resultBatchId } = req.params;
    const [[batch]] = await pool.execute(
      `SELECT rb.*, bs.semester, b.batch_name, b.session, d.department_code
       FROM result_batch rb
       JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       WHERE rb.result_batch_id = ?`,
      [resultBatchId]
    );
    if (!batch) return send(res, 404, false, "Result batch not found.");

    const [students] = await pool.execute(
      `SELECT rs.result_id, rs.total_credit, rs.earned_credit, rs.sgpa, rs.cgpa,
              s.registration_no, s.exam_roll, u.name AS student_name
       FROM result_summary rs
       JOIN students s ON s.student_id = rs.student_id
       JOIN users u ON u.user_id = s.user_id
       WHERE rs.result_batch_id = ?
       ORDER BY s.exam_roll`,
      [resultBatchId]
    );

    const [details] = await pool.execute(
      `SELECT rd.*, c.course_code, c.course_title, c.course_type, c.credit, s.exam_roll
       FROM result_details rd
       JOIN result_summary rs ON rs.result_id = rd.result_id
       JOIN students s ON s.student_id = rs.student_id
       JOIN course_offerings co ON co.offering_id = rd.offering_id
       JOIN courses c ON c.course_id = co.course_id
       WHERE rs.result_batch_id = ?
       ORDER BY s.exam_roll, c.course_code`,
      [resultBatchId]
    );

    return send(res, 200, true, "Result batch details loaded.", {
      batch,
      students,
      details
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};
