import pool from "../config/db.js";

const rollOrder = "exam_roll_sort ASC, exam_roll ASC, registration_no ASC";

// When coordinator opens ranking filters, this service loads assigned batches and semesters.
export const getCoordinatorPublishedResultOptions = async (teacherId) => {
  const [rows] = await pool.execute(
    `SELECT DISTINCT b.batch_id, b.batch_name, b.session,
            d.department_code, d.department_name
     FROM exam_coordinator_assignments eca
     JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
     JOIN batches b ON b.batch_id = bs.batch_id
     JOIN departments d ON d.department_id = b.department_id
     JOIN result_batch rb ON rb.batch_semester_id = bs.batch_semester_id
     WHERE eca.exam_coordinator_id = ?
       AND rb.status = 'published'
     ORDER BY d.department_code, b.session, b.batch_name`,
    [teacherId]
  );

  const [semesters] = await pool.execute(
    `SELECT bs.batch_semester_id, bs.batch_id, bs.semester, bs.semester_number,
            rb.published_at
     FROM exam_coordinator_assignments eca
     JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
     JOIN result_batch rb ON rb.batch_semester_id = bs.batch_semester_id
     WHERE eca.exam_coordinator_id = ?
       AND rb.status = 'published'
     ORDER BY bs.batch_id, bs.semester_number`,
    [teacherId]
  );

  return { batches: rows, semesters };
};

// When chairman opens ranking filters, this service loads department batches and semesters.
export const getChairmanPublishedResultOptions = async (departmentIds) => {
  if (!departmentIds.length) return { batches: [], semesters: [] };
  const placeholders = departmentIds.map(() => "?").join(",");

  const [batches] = await pool.execute(
    `SELECT DISTINCT b.batch_id, b.batch_name, b.session,
            d.department_code, d.department_name
     FROM batches b
     JOIN departments d ON d.department_id = b.department_id
     JOIN batch_semesters bs ON bs.batch_id = b.batch_id
     JOIN result_batch rb ON rb.batch_semester_id = bs.batch_semester_id
     WHERE b.department_id IN (${placeholders})
       AND rb.status = 'published'
     ORDER BY d.department_code, b.session, b.batch_name`,
    departmentIds
  );

  const [semesters] = await pool.execute(
    `SELECT bs.batch_semester_id, bs.batch_id, bs.semester, bs.semester_number,
            rb.published_at
     FROM batch_semesters bs
     JOIN batches b ON b.batch_id = bs.batch_id
     JOIN result_batch rb ON rb.batch_semester_id = bs.batch_semester_id
     WHERE b.department_id IN (${placeholders})
       AND rb.status = 'published'
     ORDER BY bs.batch_id, bs.semester_number`,
    departmentIds
  );

  return { batches, semesters };
};

export const coordinatorCanReadBatch = async (teacherId, batchId) => {
  const [[row]] = await pool.execute(
    `SELECT 1 AS allowed
     FROM exam_coordinator_assignments eca
     JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
     WHERE eca.exam_coordinator_id = ?
       AND bs.batch_id = ?
     LIMIT 1`,
    [teacherId, batchId]
  );
  return Boolean(row);
};

export const coordinatorCanReadBatchSemester = async (teacherId, batchSemesterId) => {
  const [[row]] = await pool.execute(
    `SELECT 1 AS allowed
     FROM exam_coordinator_assignments
     WHERE exam_coordinator_id = ?
       AND batch_semester_id = ?
     LIMIT 1`,
    [teacherId, batchSemesterId]
  );
  return Boolean(row);
};

export const chairmanCanReadBatch = async (departmentIds, batchId) => {
  if (!departmentIds.length) return false;
  const placeholders = departmentIds.map(() => "?").join(",");
  const [[row]] = await pool.execute(
    `SELECT 1 AS allowed
     FROM batches
     WHERE batch_id = ?
       AND department_id IN (${placeholders})
     LIMIT 1`,
    [batchId, ...departmentIds]
  );
  return Boolean(row);
};

export const chairmanCanReadBatchSemester = async (departmentIds, batchSemesterId) => {
  if (!departmentIds.length) return false;
  const placeholders = departmentIds.map(() => "?").join(",");
  const [[row]] = await pool.execute(
    `SELECT 1 AS allowed
     FROM batch_semesters bs
     JOIN batches b ON b.batch_id = bs.batch_id
     WHERE bs.batch_semester_id = ?
       AND b.department_id IN (${placeholders})
     LIMIT 1`,
    [batchSemesterId, ...departmentIds]
  );
  return Boolean(row);
};

// When ranking view is semester-wise, this service returns SGPA rows with dense ranks.
export const getSemesterPublishedResultRanking = async ({
  batchId,
  batchSemesterId,
  viewType = "roll"
}) => {
  const orderBy = viewType === "rank"
    ? "semester_rank ASC, exam_roll_sort ASC, exam_roll ASC, registration_no ASC"
    : rollOrder;

  const [rows] = await pool.execute(
    `SELECT ranked.*
     FROM (
       SELECT base.*,
              DENSE_RANK() OVER (ORDER BY base.sgpa DESC) AS grade_rank,
              DENSE_RANK() OVER (ORDER BY base.sgpa DESC) AS semester_rank,
              DENSE_RANK() OVER (ORDER BY base.cgpa DESC) AS overall_rank
       FROM (
         SELECT s.student_id, u.name AS student_name, s.registration_no, s.exam_roll,
                b.batch_id, b.batch_name, b.session,
                d.department_code, d.department_name,
                bs.batch_semester_id, bs.semester, bs.semester_number,
                rb.result_batch_id, rb.published_at,
                rs.total_credit, rs.earned_credit, rs.sgpa, rs.cgpa,
                rs.sgpa AS gpa,
                CASE
                  WHEN s.exam_roll REGEXP '^[0-9]+$' THEN CAST(s.exam_roll AS UNSIGNED)
                  ELSE 999999999
                END AS exam_roll_sort
         FROM result_summary rs
         JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
         JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
         JOIN batches b ON b.batch_id = bs.batch_id
         JOIN departments d ON d.department_id = b.department_id
         JOIN students s ON s.student_id = rs.student_id
         JOIN users u ON u.user_id = s.user_id
         WHERE rb.status = 'published'
           AND b.batch_id = ?
           AND bs.batch_semester_id = ?
           AND s.batch_id = b.batch_id
       ) base
     ) ranked
     ORDER BY ${orderBy}`,
    [batchId, batchSemesterId]
  );

  return {
    scope: "semester",
    rows
  };
};

// When ranking view is overall, this service returns CGPA rows with dense ranks.
export const getOverallPublishedResultRanking = async ({
  batchId,
  viewType = "roll"
}) => {
  const orderBy = viewType === "rank"
    ? "overall_rank ASC, exam_roll_sort ASC, exam_roll ASC, registration_no ASC"
    : rollOrder;

  const [rows] = await pool.execute(
    `SELECT ranked.*
     FROM (
       SELECT base.*,
              DENSE_RANK() OVER (ORDER BY base.cgpa DESC) AS grade_rank,
              NULL AS semester_rank,
              DENSE_RANK() OVER (ORDER BY base.cgpa DESC) AS overall_rank
       FROM (
         SELECT s.student_id, u.name AS student_name, s.registration_no, s.exam_roll,
                b.batch_id, b.batch_name, b.session,
                d.department_code, d.department_name,
                NULL AS batch_semester_id,
                'Overall' AS semester,
                MAX(bs.semester_number) AS semester_number,
                SUBSTRING_INDEX(
                  GROUP_CONCAT(bs.semester ORDER BY bs.semester_number DESC SEPARATOR '||'),
                  '||',
                  1
                ) AS latest_published_semester,
                MAX(rb.published_at) AS published_at,
                ROUND(SUM(c.credit), 2) AS total_credit,
                ROUND(SUM(rd.earned_credit), 2) AS earned_credit,
                NULL AS sgpa,
                ROUND(SUM(c.credit * rd.grade_point) / NULLIF(SUM(c.credit), 0), 2) AS cgpa,
                ROUND(SUM(c.credit * rd.grade_point) / NULLIF(SUM(c.credit), 0), 2) AS gpa,
                COUNT(DISTINCT rb.result_batch_id) AS published_semester_count,
                CASE
                  WHEN s.exam_roll REGEXP '^[0-9]+$' THEN CAST(s.exam_roll AS UNSIGNED)
                  ELSE 999999999
                END AS exam_roll_sort
         FROM students s
         JOIN users u ON u.user_id = s.user_id
         JOIN batches b ON b.batch_id = s.batch_id
         JOIN departments d ON d.department_id = b.department_id
         JOIN result_summary rs ON rs.student_id = s.student_id
         JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
         JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
         JOIN result_details rd ON rd.result_id = rs.result_id
         JOIN course_offerings co ON co.offering_id = rd.offering_id
         JOIN courses c ON c.course_id = co.course_id
         WHERE rb.status = 'published'
           AND s.batch_id = ?
           AND bs.batch_id = s.batch_id
         GROUP BY s.student_id, u.name, s.registration_no, s.exam_roll,
                  b.batch_id, b.batch_name, b.session,
                  d.department_code, d.department_name
       ) base
     ) ranked
     ORDER BY ${orderBy}`,
    [batchId]
  );

  return {
    scope: "overall",
    rows
  };
};
