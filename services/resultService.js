import pool from "../config/db.js";
import {
  calculateTotalMark,
  getGrade,
  round2
} from "./gradeService.js";
import {
  calculateFinalExamMark,
  checkThirdExaminerRequired
} from "./thirdExaminerService.js";

const calculateStudentCgpa = async (connection, studentId, semesterNumber) => {
  const [rows] = await connection.execute(
    `SELECT rd.grade_point, c.credit
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
     JOIN result_details rd ON rd.result_id = rs.result_id
     JOIN course_offerings co ON co.offering_id = rd.offering_id
     JOIN courses c ON c.course_id = co.course_id
     WHERE rs.student_id = ?
       AND rb.status IN ('generated', 'pending_chairman_approval', 'approved', 'published')
       AND bs.semester_number <= ?`,
    [studentId, semesterNumber]
  );

  const totalCredit = rows.reduce((sum, row) => sum + Number(row.credit), 0);
  const totalGradePoints = rows.reduce(
    (sum, row) => sum + Number(row.credit) * Number(row.grade_point),
    0
  );

  return totalCredit ? round2(totalGradePoints / totalCredit) : 0;
};

const recalculateGraduationStatus = async (connection, studentId) => {
  const [[student]] = await connection.execute(
    `SELECT department_id FROM students WHERE student_id = ?`,
    [studentId]
  );
  if (!student) return;

  const [[creditRow]] = await connection.execute(
    `SELECT COALESCE(SUM(credit), 0) AS total_credit
     FROM courses
     WHERE department_id = ? AND semester_number BETWEEN 1 AND 8`,
    [student.department_id]
  );
  const requiredCredit = Number(creditRow.total_credit);

  const [[summary]] = await connection.execute(
    `SELECT COALESCE(SUM(rs.earned_credit), 0) AS completed_credit
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     WHERE rs.student_id = ? AND rb.status = 'published'`,
    [studentId]
  );

  const [[latestCgpa]] = await connection.execute(
    `SELECT rs.cgpa
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
     WHERE rs.student_id = ? AND rb.status = 'published'
     ORDER BY bs.semester_number DESC, rb.published_at DESC, rs.result_id DESC
     LIMIT 1`,
    [studentId]
  );

  const [[failed]] = await connection.execute(
    `SELECT COUNT(*) AS total
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN result_details rd ON rd.result_id = rs.result_id
     WHERE rs.student_id = ? AND rb.status = 'published' AND rd.letter_grade = 'F'`,
    [studentId]
  );

  const [[publishedSemesters]] = await connection.execute(
    `SELECT COUNT(DISTINCT rb.batch_semester_id) AS total
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     WHERE rs.student_id = ? AND rb.status = 'published'`,
    [studentId]
  );

  const completedCredit = Number(summary.completed_credit);
  const failedCourses = Number(failed.total);
  const allSemestersPublished = Number(publishedSemesters.total) >= 8;
  const latestCgpaValue = Number(latestCgpa?.cgpa || 0);

  let status = "in_progress";
  if (failedCourses > 0) {
    status = "withheld";
  } else if (allSemestersPublished && completedCredit >= requiredCredit && latestCgpaValue >= 2.5) {
    status = "eligible";
  }

  await connection.execute(
    `INSERT INTO student_graduation_status
      (student_id, total_required_credit, completed_credit, cgpa, failed_courses, status, evaluated_at, graduated_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW(), NULL)
     ON DUPLICATE KEY UPDATE
       total_required_credit = VALUES(total_required_credit),
       completed_credit = VALUES(completed_credit),
       cgpa = VALUES(cgpa),
       failed_courses = VALUES(failed_courses),
       status = VALUES(status),
       evaluated_at = NOW(),
       graduated_at = CASE WHEN VALUES(status) = 'graduated' THEN COALESCE(graduated_at, NOW()) ELSE NULL END`,
    [studentId, requiredCredit, completedCredit, latestCgpaValue, failedCourses, status]
  );
};

// When coordinator clicks Generate Result, this service calculates and stores semester results.
export const generateResultForBatchSemester = async ({
  batchSemesterId,
  coordinatorTeacherId
}) => {
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [[coordinator]] = await connection.execute(
      `SELECT eca.exam_coordinator_id, b.department_id, bs.semester_number
       FROM exam_coordinator_assignments eca
       JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       WHERE eca.batch_semester_id = ?`,
      [batchSemesterId]
    );

    if (!coordinator || Number(coordinator.exam_coordinator_id) !== Number(coordinatorTeacherId)) {
      throw new Error("Only the assigned exam coordinator can generate this result.");
    }

    const [[tabulator]] = await connection.execute(
      `SELECT tabulator_id FROM tabulators WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );
    if (!tabulator) throw new Error("Two tabulators must be assigned before result generation.");

    const [[tabulation]] = await connection.execute(
      `SELECT status FROM tabulation_status WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );
    if (!tabulation || tabulation.status !== "verified") {
      throw new Error("Coordinator must verify tabulation before result generation.");
    }

    const [[chairman]] = await connection.execute(
      `SELECT chairman_id
       FROM chairman_assignments
       WHERE department_id = ? AND is_active = TRUE
       ORDER BY assigned_at DESC
       LIMIT 1`,
      [coordinator.department_id]
    );

    const [rows] = await connection.execute(
      `SELECT e.enrollment_id, e.student_id, e.registration_type,
              co.offering_id, c.course_type, c.credit,
              cm.attendance_mark, cm.ct_mark, cm.mid_mark,
              cm.continuous_lab_performance_mark, cm.overall_assessment_mark,
              cm.is_submitted AS component_submitted,
              fm.final_mark_id, fm.first_examiner_mark, fm.second_examiner_mark,
              fm.third_examiner_mark, fm.is_third_examiner_required,
              fm.is_batch_third_examiner, fm.final_exam_mark
       FROM course_offerings co
       JOIN courses c ON c.course_id = co.course_id
       JOIN enrollments e ON e.offering_id = co.offering_id
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       WHERE co.batch_semester_id = ?
         AND e.registration_status <> 'dropped'
       ORDER BY e.student_id, c.course_code`,
      [batchSemesterId]
    );

    if (!rows.length) {
      throw new Error("No enrolled students were found for this batch semester.");
    }

    const resultRows = [];

    for (const row of rows) {
      if (!row.component_submitted) {
        throw new Error(`Component marks are not submitted for enrollment ${row.enrollment_id}.`);
      }
      if (row.first_examiner_mark === null || row.second_examiner_mark === null) {
        throw new Error(`Final examiner marks are incomplete for enrollment ${row.enrollment_id}.`);
      }

      const check = checkThirdExaminerRequired(
        row.course_type,
        row.first_examiner_mark,
        row.second_examiner_mark
      );
      const thirdExaminerRequired = Boolean(row.is_batch_third_examiner) || check.required;

      if (thirdExaminerRequired && row.third_examiner_mark === null) {
        throw new Error(`Third examiner mark is required for enrollment ${row.enrollment_id}.`);
      }

      const finalExamMark = calculateFinalExamMark(
        row.first_examiner_mark,
        row.second_examiner_mark,
        thirdExaminerRequired ? row.third_examiner_mark : null
      );
      const totalMarks = calculateTotalMark(row.overall_assessment_mark, finalExamMark);
      const grade = await getGrade(totalMarks);
      const earnedCredit = grade.letter_grade === "F" ? 0 : Number(row.credit);

      await connection.execute(
        `UPDATE final_exam_marks
         SET difference_value = ?,
             difference_percentage = ?,
             is_third_examiner_required = ?,
             final_exam_average = ?,
             final_exam_mark = ?,
             grand_total = ?,
             is_finalized = TRUE,
             finalized_by = ?,
             finalized_at = NOW()
         WHERE final_mark_id = ?`,
        [
          check.differenceValue,
          check.differencePercentage,
          thirdExaminerRequired,
          finalExamMark,
          finalExamMark,
          totalMarks,
          coordinatorTeacherId,
          row.final_mark_id
        ]
      );

      resultRows.push({
        ...row,
        finalExamMark,
        totalMarks,
        letterGrade: grade.letter_grade,
        gradePoint: Number(grade.grade_point),
        earnedCredit
      });
    }

    await connection.execute(
      `INSERT INTO result_batch
        (batch_semester_id, tabulator_id, coordinator_id, chairman_id, status, generated_by, generated_at)
       VALUES (?, ?, ?, ?, 'generated', ?, NOW())
       ON DUPLICATE KEY UPDATE
         tabulator_id = VALUES(tabulator_id),
         coordinator_id = VALUES(coordinator_id),
         chairman_id = VALUES(chairman_id),
         status = 'generated',
         generated_by = VALUES(generated_by),
         generated_at = NOW()`,
      [
        batchSemesterId,
        tabulator.tabulator_id,
        coordinatorTeacherId,
        chairman?.chairman_id || null,
        coordinatorTeacherId
      ]
    );

    const [[resultBatch]] = await connection.execute(
      `SELECT result_batch_id FROM result_batch WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    await connection.execute(
      `DELETE rd
       FROM result_details rd
       JOIN result_summary rs ON rs.result_id = rd.result_id
       WHERE rs.result_batch_id = ?`,
      [resultBatch.result_batch_id]
    );

    const byStudent = new Map();
    for (const row of resultRows) {
      if (!byStudent.has(row.student_id)) byStudent.set(row.student_id, []);
      byStudent.get(row.student_id).push(row);
    }

    for (const [studentId, studentRows] of byStudent.entries()) {
      const totalCredit = round2(studentRows.reduce((sum, row) => sum + Number(row.credit), 0));
      const earnedCredit = round2(studentRows.reduce((sum, row) => sum + Number(row.earnedCredit), 0));
      const totalGradePoints = studentRows.reduce(
        (sum, row) => sum + Number(row.credit) * Number(row.gradePoint),
        0
      );
      const sgpa = totalCredit ? round2(totalGradePoints / totalCredit) : 0;

      await connection.execute(
        `INSERT INTO result_summary
          (student_id, result_batch_id, total_credit, earned_credit, sgpa, cgpa)
         VALUES (?, ?, ?, ?, ?, 0)
         ON DUPLICATE KEY UPDATE
           total_credit = VALUES(total_credit),
           earned_credit = VALUES(earned_credit),
           sgpa = VALUES(sgpa),
           cgpa = 0`,
        [studentId, resultBatch.result_batch_id, totalCredit, earnedCredit, sgpa]
      );

      const [[summary]] = await connection.execute(
        `SELECT result_id FROM result_summary WHERE student_id = ? AND result_batch_id = ?`,
        [studentId, resultBatch.result_batch_id]
      );

      for (const row of studentRows) {
        await connection.execute(
          `INSERT INTO result_details
            (result_id, offering_id, attendance_mark, ct_mark, mid_mark,
             continuous_lab_performance_mark, overall_assessment_mark, total_marks,
             letter_grade, grade_point, earned_credit, attempt_type, is_failed, remarks)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            summary.result_id,
            row.offering_id,
            row.attendance_mark,
            row.ct_mark,
            row.mid_mark,
            row.continuous_lab_performance_mark,
            row.overall_assessment_mark,
            row.totalMarks,
            row.letterGrade,
            row.gradePoint,
            row.earnedCredit,
            row.registration_type || "regular",
            row.letterGrade === "F",
            row.letterGrade === "F"
              ? "Failed course"
              : row.registration_type === "retake"
                ? "Retake"
                : row.registration_type === "improvement"
                  ? "Improvement"
                  : null
          ]
        );
      }
    }

    for (const studentId of byStudent.keys()) {
      const cgpa = await calculateStudentCgpa(connection, studentId, coordinator.semester_number);
      await connection.execute(
        `UPDATE result_summary SET cgpa = ? WHERE student_id = ? AND result_batch_id = ?`,
        [cgpa, studentId, resultBatch.result_batch_id]
      );
    }

    await connection.execute(
      `UPDATE batch_semesters
       SET academic_status = 'result_generated'
       WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    await connection.commit();

    return {
      result_batch_id: resultBatch.result_batch_id,
      students_processed: byStudent.size,
      rows_processed: resultRows.length
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

// When coordinator clicks Publish Approved Result, this service publishes the result batch.
export const publishResultBatch = async ({ resultBatchId, publisherTeacherId }) => {
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();
    const [[resultBatch]] = await connection.execute(
      `SELECT rb.*, eca.exam_coordinator_id
       FROM result_batch rb
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = rb.batch_semester_id
       WHERE rb.result_batch_id = ?`,
      [resultBatchId]
    );

    if (!resultBatch) throw new Error("Result batch was not found.");
    if (Number(resultBatch.exam_coordinator_id) !== Number(publisherTeacherId)) {
      throw new Error("Only the assigned coordinator can publish this result.");
    }
    if (resultBatch.status !== "approved") {
      throw new Error("Chairman approval is required before publication.");
    }

    await connection.execute(
      `UPDATE result_batch
       SET status = 'published', published_by = ?, published_at = NOW()
       WHERE result_batch_id = ?`,
      [publisherTeacherId, resultBatchId]
    );

    await connection.execute(
      `UPDATE batch_semesters
       SET academic_status = 'semester_completed',
           result_published_at = NOW(),
           semester_completed_at = NOW()
       WHERE batch_semester_id = ?`,
      [resultBatch.batch_semester_id]
    );

    // Fetch all student_ids in this batch semester
    const [enrolledStudents] = await connection.execute(
      `SELECT DISTINCT e.student_id
       FROM enrollments e
       JOIN course_offerings co ON co.offering_id = e.offering_id
       WHERE co.batch_semester_id = ? AND e.registration_status <> 'dropped'`,
      [resultBatch.batch_semester_id]
    );

    for (const student of enrolledStudents) {
      await recalculateGraduationStatus(connection, student.student_id);
    }

    await connection.commit();
    return { result_batch_id: resultBatchId, status: "published" };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};
