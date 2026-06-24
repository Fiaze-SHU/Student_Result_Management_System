import pool from "../config/db.js";
import { getTeacherProfile } from "./teacherController.js";
import { logAudit } from "../services/auditService.js";
import { calculateTotalMark, validateFinalMark } from "../services/gradeService.js";
import {
  calculateFinalExamMark,
  checkThirdExaminerRequired
} from "../services/thirdExaminerService.js";
import { ensureRetakeImprovementEnrollment } from "../services/retakeWorkflowService.js";

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data
  });
};

// Tabulator guard: confirm the teacher is assigned to the requested semester tabulation.
const getTabulatorAssignment = async (teacherId, batchSemesterId) => {
  const [rows] = await pool.execute(
    `SELECT tb.*, bs.semester, bs.academic_status, b.batch_name, b.session, d.department_code
     FROM tabulators tb
     JOIN batch_semesters bs ON bs.batch_semester_id = tb.batch_semester_id
     JOIN batches b ON b.batch_id = bs.batch_id
     JOIN departments d ON d.department_id = b.department_id
     WHERE tb.batch_semester_id = ?
       AND (tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)
     LIMIT 1`,
    [batchSemesterId, teacherId, teacherId]
  );
  return rows[0] || null;
};

const getOfferingForTabulator = async (teacherId, offeringId) => {
  const [rows] = await pool.execute(
    `SELECT co.*, c.course_type, c.course_code, c.course_title
     FROM course_offerings co
     JOIN courses c ON c.course_id = co.course_id
     JOIN tabulators tb ON tb.batch_semester_id = co.batch_semester_id
     WHERE co.offering_id = ?
       AND (tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)
     LIMIT 1`,
    [offeringId, teacherId, teacherId]
  );
  return rows[0] || null;
};

const approvedThirdExaminerExists = async (offeringId, enrollmentId) => {
  const [rows] = await pool.execute(
    `SELECT ter.request_id
     FROM third_examiner_requests ter
     LEFT JOIN third_examiner_request_students ters ON ters.request_id = ter.request_id
     WHERE ter.offering_id = ?
       AND ter.status = 'approved'
       AND (
         ter.request_scope = 'batch_wise'
         OR ters.enrollment_id = ?
       )
     LIMIT 1`,
    [offeringId, enrollmentId]
  );
  return Boolean(rows[0]);
};

// Final mark recalculation helper: rebuild discrepancy flags, averages, and totals after examiner edits.
const recalculateFinalMark = async (connection, enrollmentId, courseType, teacherId) => {
  const [[mark]] = await connection.execute(
    `SELECT * FROM final_exam_marks WHERE enrollment_id = ?`,
    [enrollmentId]
  );
  if (!mark || mark.first_examiner_mark === null || mark.second_examiner_mark === null) return;

  const check = checkThirdExaminerRequired(courseType, mark.first_examiner_mark, mark.second_examiner_mark);
  const thirdExaminerRequired = Boolean(mark.is_batch_third_examiner) || check.required;
  let finalExamMark = null;
  if (!thirdExaminerRequired || mark.third_examiner_mark !== null) {
    finalExamMark = calculateFinalExamMark(
      mark.first_examiner_mark,
      mark.second_examiner_mark,
      thirdExaminerRequired ? mark.third_examiner_mark : null
    );
  }

  const [[component]] = await connection.execute(
    `SELECT overall_assessment_mark FROM component_marks WHERE enrollment_id = ?`,
    [enrollmentId]
  );
  const total = finalExamMark !== null
    ? calculateTotalMark(component?.overall_assessment_mark || 0, finalExamMark)
    : null;

  await connection.execute(
    `UPDATE final_exam_marks
     SET difference_value = ?,
         difference_percentage = ?,
         is_third_examiner_required = ?,
         final_exam_average = ?,
         final_exam_mark = ?,
         grand_total = ?,
         is_finalized = ?,
         finalized_by = ?,
         finalized_at = CASE WHEN ? THEN NOW() ELSE NULL END
     WHERE enrollment_id = ?`,
    [
      check.differenceValue,
      check.differencePercentage,
      thirdExaminerRequired,
      finalExamMark,
      finalExamMark,
      total,
      finalExamMark !== null,
      finalExamMark !== null ? teacherId : null,
      finalExamMark !== null,
      enrollmentId
    ]
  );
};

// When tabulator opens the dashboard, this backend loads assigned tabulation semesters.
export const tabulatorAssignments = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const [rows] = await pool.execute(
      `SELECT tb.*, bs.semester, bs.academic_status, b.batch_name, b.session,
              d.department_code,
              u1.name AS tabulator_1_name, u2.name AS tabulator_2_name,
              ts.status AS tabulation_status
       FROM tabulators tb
       JOIN batch_semesters bs ON bs.batch_semester_id = tb.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       JOIN teachers t1 ON t1.teacher_id = tb.tabulator_1_id
       JOIN users u1 ON u1.user_id = t1.user_id
       JOIN teachers t2 ON t2.teacher_id = tb.tabulator_2_id
       JOIN users u2 ON u2.user_id = t2.user_id
       LEFT JOIN tabulation_status ts ON ts.batch_semester_id = tb.batch_semester_id
       WHERE tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?
       ORDER BY tb.assigned_at DESC`,
      [teacher.teacher_id, teacher.teacher_id]
    );
    return send(res, 200, true, "Tabulator assignments loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Semester work section: load the regular tabulation workspace, locks, and recheck state.
// When tabulator selects a semester, this backend loads courses, students, marks, and tabulation status.
export const semesterWork = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;
    const assignment = await getTabulatorAssignment(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not assigned as tabulator for this semester.");

    const [offerings] = await pool.execute(
      `SELECT co.*, c.course_code, c.course_title, c.course_type, c.credit,
              u.name AS course_teacher_name, DATE_FORMAT(msd.deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at
       FROM course_offerings co
       JOIN courses c ON c.course_id = co.course_id
       JOIN teachers t ON t.teacher_id = co.course_teacher_id
       JOIN users u ON u.user_id = t.user_id
       LEFT JOIN mark_submission_deadlines msd ON msd.offering_id = co.offering_id
       WHERE co.batch_semester_id = ?
       ORDER BY c.course_code`,
      [batchSemesterId]
    );

    const [students] = await pool.execute(
      `SELECT e.enrollment_id, e.offering_id, s.student_id, s.registration_no, s.exam_roll,
              u.name AS student_name,
              cm.attendance_mark, cm.ct_mark, cm.mid_mark,
              cm.continuous_lab_performance_mark, cm.overall_assessment_mark,
              cm.is_submitted AS component_submitted,
              fm.final_mark_id, fm.first_examiner_mark, fm.first_examiner_submitted,
              fm.first_examiner_locked,
              fm.second_examiner_mark, fm.second_examiner_locked,
              fm.third_examiner_mark, fm.third_examiner_locked,
              fm.difference_value, fm.difference_percentage,
              fm.is_third_examiner_required, fm.is_batch_third_examiner,
              fm.final_exam_mark, fm.grand_total, fm.is_finalized,
              EXISTS(
                SELECT 1 FROM unlock_requests ur
                WHERE ur.reference_type = 'final_mark'
                  AND ur.reference_id = fm.final_mark_id
                  AND ur.status = 'approved'
              ) AND (
                COALESCE(fm.first_examiner_locked, FALSE) = FALSE
                OR COALESCE(fm.second_examiner_locked, FALSE) = FALSE
              ) AS final_unlocked
       FROM course_offerings co
       JOIN enrollments e ON e.offering_id = co.offering_id
       JOIN students s ON s.student_id = e.student_id
       JOIN users u ON u.user_id = s.user_id
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       WHERE co.batch_semester_id = ?
         AND e.registration_status <> 'dropped'
       ORDER BY e.offering_id, s.exam_roll`,
      [batchSemesterId]
    );

    const [[tabulationStatus]] = await pool.execute(
      `SELECT status FROM tabulation_status WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    // Determine if semester-wide recheck unlock is active (any pending recheck)
    const [[recheckActive]] = await pool.execute(
      `SELECT recheck_request_id FROM recheck_requests
       WHERE batch_semester_id = ? AND status = 'pending'
       LIMIT 1`,
      [batchSemesterId]
    );

    const [requests] = await pool.execute(
      `SELECT ter.*, GROUP_CONCAT(ters.enrollment_id) AS enrollment_ids
       FROM third_examiner_requests ter
       LEFT JOIN third_examiner_request_students ters ON ters.request_id = ter.request_id
       WHERE ter.offering_id IN
         (SELECT offering_id FROM course_offerings WHERE batch_semester_id = ?)
       GROUP BY ter.request_id
       ORDER BY ter.requested_at DESC`,
      [batchSemesterId]
    );

    const [recheckRequests] = await pool.execute(
      `SELECT rr.*, u.name AS requested_by_name
       FROM recheck_requests rr
       JOIN teachers t ON t.teacher_id = rr.requested_by
       JOIN users u ON u.user_id = t.user_id
       WHERE rr.batch_semester_id = ?
       ORDER BY rr.requested_at DESC`,
      [batchSemesterId]
    );

    return send(res, 200, true, "Tabulation work loaded.", {
      assignment,
      offerings,
      students,
      thirdExaminerRequests: requests,
      recheckRequests,
      tabulationStatus: tabulationStatus || null,
      semesterRecheckUnlocked: Boolean(recheckActive)
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Second examiner section: save tabulator marks while respecting unlock and recheck rules.
// When tabulator saves second examiner mark, this backend stores it and recalculates final status.
export const saveSecondExaminerMark = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { enrollment_id, second_examiner_mark } = req.body;
    const offering = await getOfferingForTabulator(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned as tabulator for this offering.");

    const validation = validateFinalMark(offering.course_type, second_examiner_mark);
    if (validation) return send(res, 400, false, validation);

    // Check semester-wide recheck unlock
    const [[semesterRecheck]] = await pool.execute(
      `SELECT rr.recheck_request_id FROM recheck_requests rr
       JOIN course_offerings co ON co.offering_id = ?
       WHERE rr.batch_semester_id = co.batch_semester_id AND rr.status = 'pending'
       LIMIT 1`,
      [offeringId]
    );
    const semesterRecheckUnlocked = Boolean(semesterRecheck);

    await connection.beginTransaction();
    const [[existing]] = await connection.execute(
      `SELECT fm.second_examiner_locked FROM final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       WHERE fm.enrollment_id = ? AND e.offering_id = ?`,
      [enrollment_id, offeringId]
    );
    // second_examiner_locked = FALSE means either: (a) never set, (b) individually unlocked via applyUnlock,
    // or (c) semester recheck ran (createRecheck sets it to FALSE).
    if (existing?.second_examiner_locked && !semesterRecheckUnlocked) {
      throw new Error("Second examiner mark is locked. Send an unlock request to the coordinator.");
    }

    await connection.execute(
      `INSERT INTO final_exam_marks
        (enrollment_id, second_examiner_mark, second_examiner_entered_by,
         second_examiner_locked, second_examiner_entered_at)
       VALUES (?, ?, ?, TRUE, NOW())
       ON DUPLICATE KEY UPDATE
         second_examiner_mark = VALUES(second_examiner_mark),
         second_examiner_entered_by = VALUES(second_examiner_entered_by),
         second_examiner_locked = TRUE,
         second_examiner_entered_at = NOW(),
         is_finalized = FALSE`,
      [enrollment_id, second_examiner_mark, teacher.teacher_id]
    );

    await recalculateFinalMark(connection, enrollment_id, offering.course_type, teacher.teacher_id);
    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "second_examiner_mark_entry",
      tableName: "final_exam_marks",
      recordId: enrollment_id,
      newValue: req.body
    });
    return send(res, 200, true, "Second examiner mark saved and locked.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};


// When tabulator saves third examiner mark, this backend stores it after coordinator approval.
export const saveThirdExaminerMark = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { enrollment_id, third_examiner_mark } = req.body;
    const offering = await getOfferingForTabulator(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned as tabulator for this offering.");

    const validation = validateFinalMark(offering.course_type, third_examiner_mark);
    if (validation) return send(res, 400, false, validation);

    const approved = await approvedThirdExaminerExists(offeringId, enrollment_id);
    if (!approved) return send(res, 403, false, "Coordinator approval is required before third examiner marks.");

    await connection.beginTransaction();
    const [[existing]] = await connection.execute(
      `SELECT * FROM final_exam_marks WHERE enrollment_id = ?`,
      [enrollment_id]
    );
    const [[batchWise]] = await connection.execute(
      `SELECT request_id
       FROM third_examiner_requests
       WHERE offering_id = ? AND request_scope = 'batch_wise' AND status = 'approved'
       LIMIT 1`,
      [offeringId]
    );
    if (!existing?.is_third_examiner_required && !batchWise) {
      throw new Error("This enrollment is not marked as third examiner required.");
    }
    if (existing.third_examiner_locked) {
      throw new Error("Third examiner mark is locked. Send an unlock request to the coordinator.");
    }

    await connection.execute(
      `UPDATE final_exam_marks
       SET third_examiner_mark = ?,
           third_examiner_entered_by = ?,
           third_examiner_locked = TRUE,
           third_examiner_entered_at = NOW(),
           is_batch_third_examiner = ?,
           is_finalized = FALSE
       WHERE enrollment_id = ?`,
      [third_examiner_mark, teacher.teacher_id, Boolean(batchWise), enrollment_id]
    );

    await recalculateFinalMark(connection, enrollment_id, offering.course_type, teacher.teacher_id);
    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "third_examiner_mark_entry",
      tableName: "final_exam_marks",
      recordId: enrollment_id,
      newValue: req.body
    });
    return send(res, 200, true, "Third examiner mark saved and locked.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// Post-deadline first examiner section: let tabulators update first marks only in allowed states.
// When tabulator saves first examiner mark after deadline, this backend updates it if allowed.
export const saveFirstMarkAfterDeadline = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { enrollment_id, first_examiner_mark } = req.body;
    const offering = await getOfferingForTabulator(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned as tabulator for this offering.");

    const validation = validateFinalMark(offering.course_type, first_examiner_mark);
    if (validation) return send(res, 400, false, validation);

    // Check if deadline has passed
    const [[deadline]] = await pool.execute(
      `SELECT DATE_FORMAT(deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at FROM mark_submission_deadlines WHERE offering_id = ?`,
      [offeringId]
    );
    const deadlineDate = deadline && deadline.deadline_at ? new Date(deadline.deadline_at.replace(" ", "T")) : null;
    const deadlinePassed = deadlineDate && deadlineDate < new Date();

    // Check semester-wide recheck unlock (any pending recheck for this batch semester)
    const [[semesterRecheck]] = await pool.execute(
      `SELECT rr.recheck_request_id FROM recheck_requests rr
       JOIN course_offerings co ON co.offering_id = ?
       WHERE rr.batch_semester_id = co.batch_semester_id AND rr.status = 'pending'
       LIMIT 1`,
      [offeringId]
    );
    const semesterRecheckUnlocked = Boolean(semesterRecheck);

    // Check current physical lock state for this enrollment
    const [[currentMark]] = await pool.execute(
      `SELECT fm.final_mark_id, fm.first_examiner_locked, fm.first_examiner_submitted FROM final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       WHERE fm.enrollment_id = ? AND e.offering_id = ?`,
      [enrollment_id, offeringId]
    );
    let individuallyUnlocked = false;
    if (currentMark) {
      const [[unlockReq]] = await pool.execute(
        `SELECT unlock_request_id FROM unlock_requests
         WHERE reference_type = 'final_mark' AND reference_id = ? AND status = 'approved'
         LIMIT 1`,
        [currentMark.final_mark_id]
      );
      individuallyUnlocked = currentMark.first_examiner_locked === 0 && Boolean(unlockReq);
    }

    // Allow entry if: deadline passed, OR semester recheck active, OR individually unlocked
    if (!deadlinePassed && !semesterRecheckUnlocked && !individuallyUnlocked) {
      return send(res, 403, false, "Tabulator can enter first examiner mark only after the deadline or when marks are unlocked by the coordinator.");
    }

    await connection.beginTransaction();

    // Re-check inside transaction (race condition protection)
    const [[freshMark]] = await connection.execute(
      `SELECT first_examiner_locked FROM final_exam_marks WHERE enrollment_id = ?`,
      [enrollment_id]
    );
    // If still locked after all checks, only block if no semester-wide recheck
    if (freshMark?.first_examiner_locked && !semesterRecheckUnlocked) {
      throw new Error("First examiner mark is locked. Request coordinator to unlock it.");
    }

    await connection.execute(
      `INSERT INTO final_exam_marks
        (enrollment_id, first_examiner_mark, first_examiner_entered_by,
         first_examiner_submitted, first_examiner_locked, first_examiner_submitted_at)
       VALUES (?, ?, ?, TRUE, TRUE, NOW())
       ON DUPLICATE KEY UPDATE
         first_examiner_mark = VALUES(first_examiner_mark),
         first_examiner_entered_by = VALUES(first_examiner_entered_by),
         first_examiner_submitted = TRUE,
         first_examiner_locked = TRUE,
         first_examiner_submitted_at = NOW(),
         is_finalized = FALSE`,
      [enrollment_id, first_examiner_mark, teacher.teacher_id]
    );

    await recalculateFinalMark(connection, enrollment_id, offering.course_type, teacher.teacher_id);
    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "tabulator_first_examiner_mark_entry",
      tableName: "final_exam_marks",
      recordId: enrollment_id,
      newValue: req.body
    });
    return send(res, 200, true, "First examiner mark saved and locked.");
  } catch (error) {
    await connection.rollback();

    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When tabulator requests third examiner, this backend creates the request for coordinator decision.
export const requestThirdExaminer = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { request_scope, enrollment_ids = [] } = req.body;
    const offering = await getOfferingForTabulator(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned as tabulator for this offering.");
    if (!["student_wise", "batch_wise"].includes(request_scope)) {
      return send(res, 400, false, "Request scope must be student_wise or batch_wise.");
    }

    const [enrollmentRows] = await pool.execute(
      `SELECT enrollment_id
       FROM enrollments
       WHERE offering_id = ? AND registration_status <> 'dropped'`,
      [offeringId]
    );
    const totalStudents = enrollmentRows.length;
    const [requiredRows] = await pool.execute(
      `SELECT e.enrollment_id
       FROM enrollments e
       JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       WHERE e.offering_id = ?
         AND e.registration_status <> 'dropped'
         AND fm.is_third_examiner_required = TRUE`,
      [offeringId]
    );

    const requiredCount = requiredRows.length;
    const percentage = totalStudents ? (requiredCount / totalStudents) * 100 : 0;
    if (request_scope === "batch_wise" && percentage < 50) {
      return send(res, 400, false, "Batch-wise third examiner requires at least 50% students.");
    }

    const selectedEnrollmentIds = request_scope === "batch_wise"
      ? enrollmentRows.map((row) => row.enrollment_id)
      : enrollment_ids;

    if (!selectedEnrollmentIds.length) {
      return send(res, 400, false, "At least one third-examiner-required student is needed.");
    }

    const requiredSet = new Set(requiredRows.map((row) => Number(row.enrollment_id)));
    const invalidSelection = request_scope === "student_wise" &&
      selectedEnrollmentIds.some((enrollmentId) => !requiredSet.has(Number(enrollmentId)));
    if (invalidSelection) {
      return send(res, 400, false, "Only students already marked as third examiner required can be requested.");
    }

    await connection.beginTransaction();
    if (request_scope === "batch_wise") {
      const [[duplicateBatch]] = await connection.execute(
        `SELECT request_id
         FROM third_examiner_requests
         WHERE offering_id = ?
           AND request_scope = 'batch_wise'
           AND status IN ('pending', 'approved')
         LIMIT 1`,
        [offeringId]
      );
      if (duplicateBatch) {
        await connection.rollback();
        return send(res, 409, false, "A batch-wise third examiner request already exists for this course.");
      }
    } else {
      const placeholders = selectedEnrollmentIds.map(() => "?").join(",");
      const [[duplicateStudent]] = await connection.execute(
        `SELECT ter.request_id
         FROM third_examiner_requests ter
         JOIN third_examiner_request_students ters ON ters.request_id = ter.request_id
         WHERE ter.offering_id = ?
           AND ter.request_scope = 'student_wise'
           AND ter.status IN ('pending', 'approved')
           AND ters.enrollment_id IN (${placeholders})
         LIMIT 1`,
        [offeringId, ...selectedEnrollmentIds]
      );
      if (duplicateStudent) {
        await connection.rollback();
        return send(res, 409, false, "A third examiner request already exists for one of the selected students.");
      }
    }

    const [result] = await connection.execute(
      `INSERT INTO third_examiner_requests
        (offering_id, request_scope, total_students, required_students_count,
         required_percentage, requested_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        offeringId,
        request_scope,
        totalStudents,
        requiredCount,
        percentage,
        teacher.teacher_id
      ]
    );

    for (const enrollmentId of selectedEnrollmentIds) {
      await connection.execute(
        `INSERT IGNORE INTO third_examiner_request_students (request_id, enrollment_id)
         VALUES (?, ?)`,
        [result.insertId, enrollmentId]
      );
    }

    await connection.commit();
    await logAudit({
      userId: req.session.user.user_id,
      actionType: "third_examiner_request",
      tableName: "third_examiner_requests",
      recordId: result.insertId,
      newValue: { offeringId, request_scope, selectedEnrollmentIds }
    });
    return send(res, 201, true, "Third examiner request sent to coordinator.", {
      request_id: result.insertId
    });
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// Tabulation submission section: re-lock semester marks and send the batch back to the coordinator.
// When tabulator clicks Submit Tabulation, this backend sends completed tabulation to coordinator.
export const submitTabulation = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;
    const assignment = await getTabulatorAssignment(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not assigned as tabulator for this semester.");

    const [[pending]] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM course_offerings co
       JOIN enrollments e ON e.offering_id = co.offering_id
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       WHERE co.batch_semester_id = ?
         AND e.registration_status <> 'dropped'
         AND e.registration_type = 'regular'
         AND (
           cm.is_submitted IS NULL OR cm.is_submitted = FALSE
           OR fm.first_examiner_mark IS NULL
           OR fm.first_examiner_submitted IS NULL OR fm.first_examiner_submitted = FALSE
           OR fm.second_examiner_mark IS NULL
           OR (fm.is_third_examiner_required = TRUE AND fm.third_examiner_mark IS NULL)
         )`,
      [batchSemesterId]
    );

    if (pending.total > 0) {
      return send(res, 400, false, "All component, submitted first, second, and required third marks must be complete.");
    }

    await pool.execute(
      `INSERT INTO tabulation_status
        (batch_semester_id, tabulator_id, status, submitted_by, submitted_at)
       VALUES (?, ?, 'submitted', ?, NOW())
       ON DUPLICATE KEY UPDATE
         status = CASE WHEN status = 'recheck_requested' THEN 'resubmitted' ELSE 'submitted' END,
         submitted_by = VALUES(submitted_by),
         submitted_at = NOW()`,
      [batchSemesterId, assignment.tabulator_id, teacher.teacher_id]
    );

    // Re-lock first and second examiner marks after submission/resubmission
    await pool.execute(
      `UPDATE final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       SET fm.first_examiner_locked = TRUE,
           fm.first_examiner_submitted = TRUE,
           fm.second_examiner_locked = TRUE
       WHERE co.batch_semester_id = ?
         AND e.registration_status <> 'dropped'
         AND e.registration_type = 'regular'`,
      [batchSemesterId]
    );

    // Resolve all pending semester-wide recheck requests for this batch semester
    // (marks have been updated and re-locked, so the recheck cycle is complete)
    await pool.execute(
      `UPDATE recheck_requests
       SET status = 'resolved', resolved_at = NOW()
       WHERE batch_semester_id = ? AND status = 'pending'`,
      [batchSemesterId]
    );

    await pool.execute(
      `UPDATE batch_semesters SET academic_status = 'marks_processing' WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "tabulation_submission",
      tableName: "tabulation_status",
      recordId: batchSemesterId,
      newValue: { batchSemesterId }
    });
    return send(res, 200, true, "Tabulation submitted to coordinator.");
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Retake / Improvement Workflow — Tabulator
// ─────────────────────────────────────────────────────────────────────────────

// Retake workspace section: list coordinator-approved retake/improvement requests awaiting tabulator marks.
// When tabulator opens retake/improvement work, this backend loads approved attempts needing marks.
export const retakeWork = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    // Get all batch_semester_ids where this teacher is tabulator
    const [tabSemesters] = await pool.execute(
      `SELECT batch_semester_id FROM tabulators
       WHERE tabulator_1_id = ? OR tabulator_2_id = ?`,
      [teacher.teacher_id, teacher.teacher_id]
    );
    if (!tabSemesters.length) return send(res, 200, true, "No tabulator assignments.", []);

    const semesterIds = tabSemesters.map((s) => s.batch_semester_id);
    const placeholders = semesterIds.map(() => "?").join(",");

    const [rows] = await pool.execute(
      `SELECT crr.request_id, crr.student_id, crr.offering_id, crr.request_type,
              crr.status, crr.requested_at,
              COALESCE(crr.enrollment_id, fallback_e.enrollment_id) AS enrollment_id,
              crr.tabulator_submitted_at,
              crr.chairman_status,
              u.name AS student_name, s.registration_no, s.exam_roll,
              c.course_code, c.course_title, c.course_type, c.credit,
              bs.semester, b.batch_name, b.session,
              fm.first_examiner_mark, fm.first_examiner_locked,
              fm.second_examiner_mark, fm.second_examiner_locked,
              fm.third_examiner_mark, fm.third_examiner_locked,
              fm.is_third_examiner_required, fm.difference_value,
              fm.difference_percentage, fm.final_exam_mark, fm.grand_total,
              EXISTS(
                SELECT 1
                FROM third_examiner_requests ter
                LEFT JOIN third_examiner_request_students ters ON ters.request_id = ter.request_id
                WHERE ter.offering_id = crr.offering_id
                  AND ter.status = 'approved'
                  AND (
                    ter.request_scope = 'batch_wise'
                    OR ters.enrollment_id = COALESCE(request_e.enrollment_id, fallback_e.enrollment_id)
                  )
              ) AS third_examiner_approved,
              EXISTS(
                SELECT 1
                FROM third_examiner_requests ter
                LEFT JOIN third_examiner_request_students ters ON ters.request_id = ter.request_id
                WHERE ter.offering_id = crr.offering_id
                  AND ter.status = 'pending'
                  AND (
                    ter.request_scope = 'batch_wise'
                    OR ters.enrollment_id = COALESCE(request_e.enrollment_id, fallback_e.enrollment_id)
                  )
              ) AS third_examiner_pending,
              cm.overall_assessment_mark
       FROM course_registration_requests crr
       JOIN students s ON s.student_id = crr.student_id
       JOIN users u ON u.user_id = s.user_id
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       LEFT JOIN enrollments request_e ON request_e.enrollment_id = crr.enrollment_id
       LEFT JOIN enrollments fallback_e
         ON fallback_e.student_id = crr.student_id
        AND fallback_e.offering_id = crr.offering_id
        AND fallback_e.registration_status <> 'dropped'
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = COALESCE(request_e.enrollment_id, fallback_e.enrollment_id)
       LEFT JOIN component_marks cm ON cm.enrollment_id = COALESCE(request_e.enrollment_id, fallback_e.enrollment_id)
       WHERE crr.request_type IN ('retake', 'improvement')
         AND crr.status = 'approved'
         AND crr.tabulator_submitted_at IS NULL
         AND co.batch_semester_id IN (${placeholders})
       ORDER BY crr.requested_at DESC`,
      semesterIds
    );

    return send(res, 200, true, "Retake/Improvement work loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When tabulator saves retake/improvement first mark, this backend stores the first examiner mark.
export const saveRetakeFirstMark = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const { requestId } = req.params;
    const { first_examiner_mark } = req.body;

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT crr.*, co.batch_semester_id, c.course_type
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       WHERE crr.request_id = ? FOR UPDATE`,
      [requestId]
    );

    if (!request) { await connection.rollback(); return send(res, 404, false, "Request not found."); }
    if (!["retake", "improvement"].includes(request.request_type)) {
      await connection.rollback();
      return send(res, 400, false, "Only retake or improvement request marks can be updated here.");
    }
    if (request.status !== "approved") {
      await connection.rollback();
      return send(res, 400, false, "Request must be approved before entering marks.");
    }
    if (request.tabulator_submitted_at) {
      await connection.rollback();
      return send(res, 400, false, "Marks already submitted for this request.");
    }

    // Verify tabulator assignment for this semester
    const assignment = await getTabulatorAssignment(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) { await connection.rollback(); return send(res, 403, false, "You are not assigned as tabulator for this semester."); }

    const validation = validateFinalMark(request.course_type, first_examiner_mark);
    if (validation) { await connection.rollback(); return send(res, 400, false, validation); }

    const preparedRequest = await ensureRetakeImprovementEnrollment(connection, request);

    await connection.execute(
      `INSERT INTO final_exam_marks
        (enrollment_id, first_examiner_mark, first_examiner_entered_by,
         first_examiner_submitted, first_examiner_locked, first_examiner_submitted_at)
       VALUES (?, ?, ?, TRUE, FALSE, NOW())
       ON DUPLICATE KEY UPDATE
         first_examiner_mark = VALUES(first_examiner_mark),
         first_examiner_entered_by = VALUES(first_examiner_entered_by),
         first_examiner_submitted = TRUE,
         first_examiner_locked = FALSE,
         first_examiner_submitted_at = NOW(),
         is_finalized = FALSE`,
      [preparedRequest.enrollment_id, first_examiner_mark, teacher.teacher_id]
    );

    await recalculateFinalMark(connection, preparedRequest.enrollment_id, request.course_type, teacher.teacher_id);
    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "retake_first_examiner_mark",
      tableName: "final_exam_marks",
      recordId: preparedRequest.enrollment_id,
      newValue: { first_examiner_mark, requestId }
    });
    return send(res, 200, true, "First examiner mark saved.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When tabulator saves retake/improvement second mark, this backend stores the second examiner mark.
export const saveRetakeSecondMark = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const { requestId } = req.params;
    const { second_examiner_mark } = req.body;

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT crr.*, co.batch_semester_id, c.course_type
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       WHERE crr.request_id = ? FOR UPDATE`,
      [requestId]
    );

    if (!request) { await connection.rollback(); return send(res, 404, false, "Request not found."); }
    if (!["retake", "improvement"].includes(request.request_type)) {
      await connection.rollback();
      return send(res, 400, false, "Only retake or improvement request marks can be updated here.");
    }
    if (request.status !== "approved") {
      await connection.rollback();
      return send(res, 400, false, "Request must be approved before entering marks.");
    }
    if (request.tabulator_submitted_at) {
      await connection.rollback();
      return send(res, 400, false, "Marks already submitted for this request.");
    }

    const assignment = await getTabulatorAssignment(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) { await connection.rollback(); return send(res, 403, false, "You are not assigned as tabulator for this semester."); }

    const validation = validateFinalMark(request.course_type, second_examiner_mark);
    if (validation) { await connection.rollback(); return send(res, 400, false, validation); }

    const preparedRequest = await ensureRetakeImprovementEnrollment(connection, request);

    await connection.execute(
      `INSERT INTO final_exam_marks
        (enrollment_id, second_examiner_mark, second_examiner_entered_by,
         second_examiner_locked, second_examiner_entered_at)
       VALUES (?, ?, ?, FALSE, NOW())
       ON DUPLICATE KEY UPDATE
         second_examiner_mark = VALUES(second_examiner_mark),
         second_examiner_entered_by = VALUES(second_examiner_entered_by),
         second_examiner_locked = FALSE,
         second_examiner_entered_at = NOW(),
         is_finalized = FALSE`,
      [preparedRequest.enrollment_id, second_examiner_mark, teacher.teacher_id]
    );

    await recalculateFinalMark(connection, preparedRequest.enrollment_id, request.course_type, teacher.teacher_id);
    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "retake_second_examiner_mark",
      tableName: "final_exam_marks",
      recordId: preparedRequest.enrollment_id,
      newValue: { second_examiner_mark, requestId }
    });
    return send(res, 200, true, "Second examiner mark saved.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When tabulator submits retake/improvement marks, this backend locks them for coordinator review.
export const submitRetakeMark = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const { requestId } = req.params;

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT crr.*, co.batch_semester_id, c.course_type
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       WHERE crr.request_id = ? FOR UPDATE`,
      [requestId]
    );

    if (!request) { await connection.rollback(); return send(res, 404, false, "Request not found."); }
    if (!["retake", "improvement"].includes(request.request_type)) {
      await connection.rollback();
      return send(res, 400, false, "Only retake or improvement requests can be submitted here.");
    }
    if (request.status !== "approved") {
      await connection.rollback();
      return send(res, 400, false, "Request must be coordinator-approved before submission.");
    }
    if (request.tabulator_submitted_at) {
      await connection.rollback();
      return send(res, 400, false, "Marks already submitted for this request.");
    }

    const assignment = await getTabulatorAssignment(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) { await connection.rollback(); return send(res, 403, false, "You are not assigned as tabulator for this semester."); }

    const preparedRequest = await ensureRetakeImprovementEnrollment(connection, request);

    // Validate both marks exist and third examiner work is complete when required.
    const [[marks]] = await connection.execute(
      `SELECT first_examiner_mark, second_examiner_mark,
              third_examiner_mark, is_third_examiner_required
       FROM final_exam_marks WHERE enrollment_id = ?`,
      [preparedRequest.enrollment_id]
    );

    if (!marks || marks.first_examiner_mark === null || marks.second_examiner_mark === null) {
      await connection.rollback();
      return send(res, 400, false, "Both first and second examiner marks must be entered before submission.");
    }
    if (marks.is_third_examiner_required && marks.third_examiner_mark === null) {
      await connection.rollback();
      return send(res, 400, false, "Third examiner mark is required before submission.");
    }

    await connection.execute(
      `UPDATE course_registration_requests
       SET tabulator_submitted_at = NOW()
       WHERE request_id = ?`,
      [requestId]
    );

    await connection.execute(
      `UPDATE final_exam_marks
       SET first_examiner_locked = TRUE,
           second_examiner_locked = TRUE,
           third_examiner_locked = CASE
             WHEN third_examiner_mark IS NULL THEN third_examiner_locked
             ELSE TRUE
           END
       WHERE enrollment_id = ?`,
      [preparedRequest.enrollment_id]
    );

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "retake_tabulator_submitted",
      tableName: "course_registration_requests",
      recordId: requestId,
      newValue: { tabulator_submitted_at: new Date().toISOString() }
    });
    return send(res, 200, true, "Retake/Improvement marks submitted to coordinator for verification and publication.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};
