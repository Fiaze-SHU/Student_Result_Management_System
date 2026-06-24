import pool from "../config/db.js";
import { getTeacherProfile } from "./teacherController.js";
import { logAudit } from "../services/auditService.js";
import {
  generateResultForBatchSemester,
  publishResultBatch
} from "../services/resultService.js";
import {
  prepareRetakeImprovementEnrollment
} from "../services/retakeWorkflowService.js";
import { ensureComponentMarkWorkflowColumns } from "../services/componentMarkWorkflowService.js";
import {
  coordinatorCanReadBatch,
  coordinatorCanReadBatchSemester,
  getCoordinatorPublishedResultOptions,
  getOverallPublishedResultRanking,
  getSemesterPublishedResultRanking
} from "../services/publishedResultRankingService.js";

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data
  });
};

const toId = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

// Coordinator guard: confirm the logged-in teacher owns the semester coordination role.
const ensureCoordinator = async (teacherId, batchSemesterId) => {
  const [rows] = await pool.execute(
    `SELECT eca.*, bs.semester, bs.academic_status, bs.class_completed_at,
            b.batch_name, b.session
     FROM exam_coordinator_assignments eca
     JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
     JOIN batches b ON b.batch_id = bs.batch_id
     WHERE eca.batch_semester_id = ? AND eca.exam_coordinator_id = ?
     LIMIT 1`,
    [batchSemesterId, teacherId]
  );
  return rows[0] || null;
};

const getCoordinatorForOffering = async (teacherId, offeringId) => {
  const [rows] = await pool.execute(
    `SELECT eca.*
     FROM course_offerings co
     JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = co.batch_semester_id
     WHERE co.offering_id = ? AND eca.exam_coordinator_id = ?
     LIMIT 1`,
    [offeringId, teacherId]
  );
  return rows[0] || null;
};

// Result invalidation helper: force unpublished semester results back into recheck state after mark changes.
const markUnpublishedResultDirtyForBatch = async (connection, batchSemesterId) => {
  await connection.execute(
    `UPDATE tabulation_status
     SET status = 'recheck_requested',
         verified_by = NULL,
         verified_at = NULL
     WHERE batch_semester_id = ?
       AND status IN ('submitted', 'resubmitted', 'verified')`,
    [batchSemesterId]
  );

  await connection.execute(
    `UPDATE result_batch
     SET status = 'recheck_requested',
         approved_by = NULL,
         approved_at = NULL
     WHERE batch_semester_id = ?
       AND status <> 'published'`,
    [batchSemesterId]
  );
};

const markUnpublishedResultDirtyForReference = async (connection, referenceType, referenceId) => {
  const queries = {
    component_mark: [
      `SELECT co.batch_semester_id
       FROM component_marks cm
       JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       WHERE cm.component_mark_id = ?
       LIMIT 1`,
      [referenceId]
    ],
    final_mark: [
      `SELECT co.batch_semester_id
       FROM final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       WHERE fm.final_mark_id = ?
       LIMIT 1`,
      [referenceId]
    ]
  };

  const query = queries[referenceType];
  if (!query) return;
  const [[row]] = await connection.execute(query[0], query[1]);
  if (row?.batch_semester_id) {
    await markUnpublishedResultDirtyForBatch(connection, row.batch_semester_id);
  }
};

const coordinatorCanHandleUnlock = async (teacherId, unlockRequest) => {
  const { reference_type: type, reference_id: id } = unlockRequest;
  const queries = {
    component_mark: [
      `SELECT eca.coordinator_assignment_id
       FROM component_marks cm
       JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = co.batch_semester_id
       WHERE cm.component_mark_id = ? AND eca.exam_coordinator_id = ?
       LIMIT 1`,
      [id, teacherId]
    ],
    final_mark: [
      `SELECT eca.coordinator_assignment_id
       FROM final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = co.batch_semester_id
       WHERE fm.final_mark_id = ? AND eca.exam_coordinator_id = ?
       LIMIT 1`,
      [id, teacherId]
    ],
    tabulation: [
      `SELECT eca.coordinator_assignment_id
       FROM exam_coordinator_assignments eca
       LEFT JOIN tabulation_status ts ON ts.batch_semester_id = eca.batch_semester_id
       WHERE eca.exam_coordinator_id = ?
         AND (eca.batch_semester_id = ? OR ts.tabulation_status_id = ?)
       LIMIT 1`,
      [teacherId, id, id]
    ],
    result_batch: [
      `SELECT eca.coordinator_assignment_id
       FROM result_batch rb
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = rb.batch_semester_id
       WHERE rb.result_batch_id = ? AND eca.exam_coordinator_id = ?
       LIMIT 1`,
      [id, teacherId]
    ]
  };

  const query = queries[type];
  if (!query) return false;
  const [rows] = await pool.execute(query[0], query[1]);
  return Boolean(rows[0]);
};

// Unlock apply helper: reopen the real mark/workflow rows that a coordinator approves.
const applyUnlock = async (connection, referenceType, referenceId) => {
  let result = null;
  if (referenceType === "component_mark") {
    const [updateResult] = await connection.execute(
      `UPDATE component_marks
       SET is_locked = FALSE,
           is_submitted = FALSE,
           attendance_locked = FALSE,
           attendance_submitted = FALSE,
           ct_locked = FALSE,
           ct_submitted = FALSE,
           mid_locked = FALSE,
           mid_submitted = FALSE,
           lab_performance_locked = FALSE,
           lab_performance_submitted = FALSE
       WHERE component_mark_id = ?`,
      [referenceId]
    );
    result = updateResult;
    await markUnpublishedResultDirtyForReference(connection, referenceType, referenceId);
  }

  if (referenceType === "final_mark") {
    const [updateResult] = await connection.execute(
      `UPDATE final_exam_marks
       SET first_examiner_locked = FALSE,
           first_examiner_submitted = FALSE,
           second_examiner_locked = FALSE,
           third_examiner_locked = FALSE,
           is_finalized = FALSE,
           finalized_by = NULL,
           finalized_at = NULL
       WHERE final_mark_id = ?`,
      [referenceId]
    );
    result = updateResult;
    await markUnpublishedResultDirtyForReference(connection, referenceType, referenceId);
  }

  if (referenceType === "tabulation") {
    const [updateResult] = await connection.execute(
      `UPDATE tabulation_status
       SET status = 'recheck_requested'
       WHERE tabulation_status_id = ? OR batch_semester_id = ?`,
      [referenceId, referenceId]
    );
    result = updateResult;
  }

  if (referenceType === "result_batch") {
    const [updateResult] = await connection.execute(
      `UPDATE result_batch SET status = 'draft' WHERE result_batch_id = ?`,
      [referenceId]
    );
    result = updateResult;
  }

  if (!result || result.affectedRows === 0) {
    throw new Error("Unlock reference could not be updated.");
  }
};

// When coordinator opens the dashboard, this backend loads assigned semesters.
export const coordinatorAssignments = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const [rows] = await pool.execute(
      `SELECT eca.*, bs.semester, bs.academic_status,
              b.batch_name, b.session, d.department_code
       FROM exam_coordinator_assignments eca
       JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       WHERE eca.exam_coordinator_id = ?
       ORDER BY eca.assigned_at DESC`,
      [teacher.teacher_id]
    );
    return send(res, 200, true, "Coordinator assignments loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator opens Published Result Ranking, this backend loads batch and semester filters.
export const coordinatorPublishedResultOptions = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const data = await getCoordinatorPublishedResultOptions(teacher.teacher_id);
    return send(res, 200, true, "Published result options loaded.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator changes ranking filters, this backend loads roll-wise or rank-wise published results.
export const coordinatorPublishedResults = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const batchId = toId(req.query.batch_id);
    const batchSemesterId = req.query.batch_semester_id === "overall"
      ? null
      : toId(req.query.batch_semester_id);
    const viewType = req.query.view_type === "rank" ? "rank" : "roll";

    if (!batchId) return send(res, 400, false, "Valid batch is required.");

    if (batchSemesterId) {
      const allowedSemester = await coordinatorCanReadBatchSemester(teacher.teacher_id, batchSemesterId);
      if (!allowedSemester) return send(res, 403, false, "You are not assigned to this batch semester.");

      const data = await getSemesterPublishedResultRanking({
        batchId,
        batchSemesterId,
        viewType
      });
      return send(res, 200, true, "Published semester result loaded.", data);
    }

    const allowedBatch = await coordinatorCanReadBatch(teacher.teacher_id, batchId);
    if (!allowedBatch) return send(res, 403, false, "You are not assigned to this batch.");

    const data = await getOverallPublishedResultRanking({ batchId, viewType });
    return send(res, 200, true, "Published overall result loaded.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator selects a semester, this backend loads tabulation, courses, requests, and result status.
export const coordinatorOverview = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;
    const assignment = await ensureCoordinator(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this semester.");

    const [courses] = await pool.execute(
      `SELECT co.*, c.course_code, c.course_title, c.course_type,
              u.name AS course_teacher_name, DATE_FORMAT(msd.deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at,
              (SELECT COUNT(*)
               FROM enrollments e
               WHERE e.offering_id = co.offering_id AND e.registration_status <> 'dropped') AS enrolled_students,
              (SELECT COUNT(*)
               FROM enrollments e
               JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
               WHERE e.offering_id = co.offering_id
                 AND e.registration_status <> 'dropped'
                 AND cm.is_submitted = TRUE) AS submitted_components,
              (SELECT COUNT(*)
               FROM enrollments e
               JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
               WHERE e.offering_id = co.offering_id
                 AND e.registration_status <> 'dropped'
                 AND fm.first_examiner_submitted = TRUE) AS submitted_finals
       FROM course_offerings co
       JOIN courses c ON c.course_id = co.course_id
       JOIN teachers t ON t.teacher_id = co.course_teacher_id
       JOIN users u ON u.user_id = t.user_id
       LEFT JOIN mark_submission_deadlines msd ON msd.offering_id = co.offering_id
       WHERE co.batch_semester_id = ?
       ORDER BY c.course_code`,
      [batchSemesterId]
    );

    const [thirdRequests] = await pool.execute(
      `SELECT ter.*, c.course_code, c.course_title, u.name AS requested_by_name
       FROM third_examiner_requests ter
       JOIN course_offerings co ON co.offering_id = ter.offering_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN teachers t ON t.teacher_id = ter.requested_by
       JOIN users u ON u.user_id = t.user_id
       WHERE co.batch_semester_id = ?
       ORDER BY ter.requested_at DESC`,
      [batchSemesterId]
    );

    const [rechecks] = await pool.execute(
      `SELECT rr.*, c.course_code, u.name AS requested_by_name
       FROM recheck_requests rr
       LEFT JOIN course_offerings co ON co.offering_id = rr.offering_id
       LEFT JOIN courses c ON c.course_id = co.course_id
       JOIN teachers t ON t.teacher_id = rr.requested_by
       JOIN users u ON u.user_id = t.user_id
       WHERE rr.batch_semester_id = ?
       ORDER BY rr.requested_at DESC`,
      [batchSemesterId]
    );

    const [[tabulation]] = await pool.execute(
      `SELECT ts.*, u.name AS submitted_by_name
       FROM tabulation_status ts
       LEFT JOIN teachers t ON t.teacher_id = ts.submitted_by
       LEFT JOIN users u ON u.user_id = t.user_id
       WHERE ts.batch_semester_id = ?`,
      [batchSemesterId]
    );

    const [[resultBatch]] = await pool.execute(
      `SELECT * FROM result_batch WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    return send(res, 200, true, "Coordinator overview loaded.", {
      assignment,
      courses,
      thirdRequests,
      rechecks,
      tabulation,
      resultBatch
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator sets a deadline, this backend saves the mark submission deadline.
export const setDeadline = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { deadline_at } = req.body;
    if (!deadline_at) return send(res, 400, false, "Deadline date and time are required.");

    const assignment = await getCoordinatorForOffering(teacher.teacher_id, offeringId);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this offering.");

    await pool.execute(
      `INSERT INTO mark_submission_deadlines (offering_id, deadline_at, set_by)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         deadline_at = VALUES(deadline_at),
         set_by = VALUES(set_by),
         created_at = NOW()`,
      [offeringId, deadline_at, teacher.teacher_id]
    );

    await pool.execute(
      `UPDATE batch_semesters SET academic_status = 'exam_running' WHERE batch_semester_id = ?`,
      [assignment.batch_semester_id]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "set_mark_deadline",
      tableName: "mark_submission_deadlines",
      recordId: offeringId,
      newValue: req.body
    });
    return send(res, 200, true, "Deadline saved successfully.");
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator clicks Issue Semester Notice, this backend opens attendance entry for the semester.
export const issueClassCompleteNotice = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;

    const assignment = await ensureCoordinator(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this semester.");

    await connection.beginTransaction();

    await connection.execute(
      `UPDATE batch_semesters
       SET academic_status = 'classes_completed',
           class_completed_at = COALESCE(class_completed_at, NOW())
       WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    await connection.execute(
      `UPDATE course_offerings
       SET is_class_completed = TRUE,
           class_completed_at = COALESCE(class_completed_at, NOW()),
           status = CASE
             WHEN status IN ('draft', 'running') THEN 'class_completed'
             ELSE status
           END
       WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "semester_class_completed",
      tableName: "batch_semesters",
      recordId: batchSemesterId,
      newValue: { batchSemesterId }
    });

    return send(res, 200, true, "Semester class complete notice issued. Attendance marks are now open for all courses in this semester.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When coordinator approves or rejects third examiner request, this backend updates the request and mark rows.
export const decideThirdRequest = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { requestId } = req.params;
    const { decision } = req.body;
    if (!["approved", "rejected"].includes(decision)) {
      return send(res, 400, false, "Decision must be approved or rejected.");
    }

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT ter.*, co.batch_semester_id
       FROM third_examiner_requests ter
       JOIN course_offerings co ON co.offering_id = ter.offering_id
       WHERE ter.request_id = ?
       FOR UPDATE`,
      [requestId]
    );
    if (!request) {
      await connection.rollback();
      return send(res, 404, false, "Third examiner request not found.");
    }
    if (request.status !== "pending") {
      await connection.rollback();
      return send(res, 400, false, "Only pending third examiner requests can be decided.");
    }

    const assignment = await ensureCoordinator(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) {
      await connection.rollback();
      return send(res, 403, false, "You are not the coordinator for this request.");
    }

    if (decision === "approved") {
      if (request.request_scope === "batch_wise") {
        await connection.execute(
          `UPDATE final_exam_marks fm
           JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
           SET fm.is_third_examiner_required = TRUE,
               fm.is_batch_third_examiner = TRUE,
               fm.third_examiner_locked = FALSE,
               fm.final_exam_average = CASE WHEN fm.third_examiner_mark IS NULL THEN NULL ELSE fm.final_exam_average END,
               fm.final_exam_mark = CASE WHEN fm.third_examiner_mark IS NULL THEN NULL ELSE fm.final_exam_mark END,
               fm.grand_total = CASE WHEN fm.third_examiner_mark IS NULL THEN NULL ELSE fm.grand_total END,
               fm.is_finalized = FALSE,
               fm.finalized_by = NULL,
               fm.finalized_at = NULL
           WHERE e.offering_id = ?
             AND e.registration_status <> 'dropped'
             AND fm.first_examiner_mark IS NOT NULL
             AND fm.second_examiner_mark IS NOT NULL`,
          [request.offering_id]
        );
      } else {
        await connection.execute(
          `UPDATE final_exam_marks fm
           JOIN third_examiner_request_students ters ON ters.enrollment_id = fm.enrollment_id
           SET fm.is_third_examiner_required = TRUE,
               fm.is_batch_third_examiner = FALSE,
               fm.third_examiner_locked = FALSE,
               fm.final_exam_average = CASE WHEN fm.third_examiner_mark IS NULL THEN NULL ELSE fm.final_exam_average END,
               fm.final_exam_mark = CASE WHEN fm.third_examiner_mark IS NULL THEN NULL ELSE fm.final_exam_mark END,
               fm.grand_total = CASE WHEN fm.third_examiner_mark IS NULL THEN NULL ELSE fm.grand_total END,
               fm.is_finalized = FALSE,
               fm.finalized_by = NULL,
               fm.finalized_at = NULL
           WHERE ters.request_id = ?`,
          [requestId]
        );
      }
    }

    await connection.execute(
      `UPDATE third_examiner_requests
       SET status = ?, approved_by = ?, decided_at = NOW()
       WHERE request_id = ?`,
      [decision, teacher.teacher_id, requestId]
    );

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: `third_examiner_${decision}`,
      tableName: "third_examiner_requests",
      recordId: requestId,
      newValue: { decision }
    });
    return send(res, 200, true, `Third examiner request ${decision}.`);
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When coordinator opens unlock requests, this backend loads pending teacher and tabulator requests.
export const unlockRequests = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const [rows] = await pool.execute(
      `SELECT ur.*, u.name AS requested_by_name, u.role AS requested_by_role
       FROM unlock_requests ur
       JOIN users u ON u.user_id = ur.requested_by
       ORDER BY ur.requested_at DESC
       LIMIT 300`
    );
    const visibleRows = [];
    for (const row of rows) {
      if (await coordinatorCanHandleUnlock(teacher.teacher_id, row)) {
        visibleRows.push(row);
      }
    }
    return send(res, 200, true, "Unlock requests loaded.", visibleRows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Unlock decision section: approve or reject teacher/tabulator unlock requests transactionally.
// When coordinator clicks approve or reject unlock, this backend applies the unlock decision.
export const decideUnlockRequest = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { unlockRequestId } = req.params;
    const { decision } = req.body;
    if (!["approved", "rejected"].includes(decision)) {
      return send(res, 400, false, "Decision must be approved or rejected.");
    }

    if (decision === "approved") {
      await ensureComponentMarkWorkflowColumns();
    }

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT * FROM unlock_requests WHERE unlock_request_id = ? FOR UPDATE`,
      [unlockRequestId]
    );
    if (!request) {
      await connection.rollback();
      return send(res, 404, false, "Unlock request not found.");
    }
    if (request.status !== "pending") {
      await connection.rollback();
      return send(res, 400, false, "Only pending unlock requests can be decided.");
    }

    const allowed = await coordinatorCanHandleUnlock(teacher.teacher_id, request);
    if (!allowed) {
      await connection.rollback();
      return send(res, 403, false, "You are not allowed to decide this unlock request.");
    }

    if (decision === "approved") {
      await applyUnlock(connection, request.reference_type, request.reference_id);
    }

    await connection.execute(
      `UPDATE unlock_requests
       SET status = ?, approved_by = ?, decided_at = NOW()
       WHERE unlock_request_id = ?`,
      [decision, req.session.user.user_id, unlockRequestId]
    );

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: `unlock_${decision}`,
      tableName: "unlock_requests",
      recordId: unlockRequestId,
      newValue: { decision }
    });
    return send(res, 200, true, `Unlock request ${decision}.`);
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When coordinator clicks Send Recheck Request, this backend unlocks tabulation for recheck.
export const createRecheck = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;
    const { offering_id, enrollment_id, reason } = req.body;
    if (!reason) return send(res, 400, false, "Reason is required.");

    const assignment = await ensureCoordinator(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this semester.");

    const [result] = await pool.execute(
      `INSERT INTO recheck_requests
        (batch_semester_id, offering_id, enrollment_id, reason, requested_by)
       VALUES (?, ?, ?, ?, ?)`,
      [batchSemesterId, offering_id || null, enrollment_id || null, reason, teacher.teacher_id]
    );

    await pool.execute(
      `UPDATE tabulation_status SET status = 'recheck_requested' WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    await pool.execute(
      `UPDATE result_batch SET status = 'recheck_requested' WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );

    // Semester-wide unlock: allow tabulators to update first and second examiner marks
    await pool.execute(
      `UPDATE final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       SET fm.first_examiner_locked = FALSE,
           fm.second_examiner_locked = FALSE,
           fm.is_finalized = FALSE
       WHERE co.batch_semester_id = ?
         AND e.registration_status <> 'dropped'`,
      [batchSemesterId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "recheck_request",
      tableName: "recheck_requests",
      recordId: result.insertId,
      newValue: req.body
    });
    return send(res, 201, true, "Recheck request created. Tabulator marks have been unlocked for the semester.", {
      recheck_request_id: result.insertId
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator clicks Verify Tabulation, this backend marks submitted tabulation as verified.
export const verifyTabulation = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;
    const assignment = await ensureCoordinator(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this semester.");

    const [[tabulation]] = await pool.execute(
      `SELECT status FROM tabulation_status WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );
    if (!tabulation || !["submitted", "resubmitted"].includes(tabulation.status)) {
      return send(res, 400, false, "Submitted tabulation is required before verification.");
    }

    await pool.execute(
      `UPDATE tabulation_status
       SET status = 'verified', verified_by = ?, verified_at = NOW()
       WHERE batch_semester_id = ?`,
      [teacher.teacher_id, batchSemesterId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "tabulation_verified",
      tableName: "tabulation_status",
      recordId: batchSemesterId,
      newValue: { batchSemesterId }
    });
    return send(res, 200, true, "Tabulation verified.");
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator clicks Generate Result, this backend creates semester result summaries and details.
export const generateResult = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { batchSemesterId } = req.params;
    const assignment = await ensureCoordinator(teacher.teacher_id, batchSemesterId);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this semester.");

    const data = await generateResultForBatchSemester({
      batchSemesterId,
      coordinatorTeacherId: teacher.teacher_id
    });

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "result_generation",
      tableName: "result_batch",
      recordId: data.result_batch_id,
      newValue: data
    });
    return send(res, 200, true, "Result generated successfully.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator clicks Send to Chairman, this backend sends the generated result for chairman approval.
export const sendToChairman = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { resultBatchId } = req.params;
    const [[resultBatch]] = await pool.execute(
      `SELECT rb.*, eca.exam_coordinator_id
       FROM result_batch rb
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = rb.batch_semester_id
       WHERE rb.result_batch_id = ?`,
      [resultBatchId]
    );
    if (!resultBatch) return send(res, 404, false, "Result batch not found.");
    if (Number(resultBatch.exam_coordinator_id) !== Number(teacher.teacher_id)) {
      return send(res, 403, false, "You are not the coordinator for this result.");
    }
    if (!["generated", "verified"].includes(resultBatch.status)) {
      return send(res, 400, false, "Only generated or verified results can be sent to chairman.");
    }

    await pool.execute(
      `UPDATE result_batch SET status = 'pending_chairman_approval' WHERE result_batch_id = ?`,
      [resultBatchId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "send_result_to_chairman",
      tableName: "result_batch",
      recordId: resultBatchId,
      newValue: { status: "pending_chairman_approval" }
    });
    return send(res, 200, true, "Result sent to chairman for approval.");
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator clicks Publish Approved Result, this backend publishes the chairman-approved result.
export const publishResult = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { resultBatchId } = req.params;
    const data = await publishResultBatch({
      resultBatchId,
      publisherTeacherId: teacher.teacher_id
    });

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "result_publication",
      tableName: "result_batch",
      recordId: resultBatchId,
      newValue: data
    });
    return send(res, 200, true, "Result published and semester completed.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Retake / Improvement Workflow — Coordinator
// ─────────────────────────────────────────────────────────────────────────────

// When coordinator opens retake/improvement requests, this backend loads student requests for assigned semesters.
export const listRetakeRequests = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const [coordSemesters] = await pool.execute(
      `SELECT batch_semester_id FROM exam_coordinator_assignments WHERE exam_coordinator_id = ?`,
      [teacher.teacher_id]
    );
    if (!coordSemesters.length) return send(res, 200, true, "No coordinator assignments.", []);

    const semesterIds = coordSemesters.map((s) => s.batch_semester_id);
    const placeholders = semesterIds.map(() => "?").join(",");

    const [rows] = await pool.execute(
      `SELECT crr.request_id, crr.student_id, crr.offering_id, crr.request_type,
              crr.reason, crr.status, crr.requested_at, crr.decided_at,
              COALESCE(crr.enrollment_id, fallback_e.enrollment_id) AS enrollment_id,
              crr.chairman_status, crr.tabulator_submitted_at,
              crr.capped_total_marks, crr.capped_letter_grade, crr.capped_grade_point,
              u.name AS student_name, s.registration_no, s.exam_roll,
              c.course_code, c.course_title, c.course_type,
              bs.semester, bs.batch_semester_id,
              b.batch_name, b.session,
              decider.name AS decided_by_name,
              fm.first_examiner_mark, fm.second_examiner_mark,
              fm.third_examiner_mark, fm.is_third_examiner_required,
              fm.difference_value, fm.difference_percentage,
              fm.grand_total AS tabulated_total
       FROM course_registration_requests crr
       JOIN students s ON s.student_id = crr.student_id
       JOIN users u ON u.user_id = s.user_id
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       LEFT JOIN users decider ON decider.user_id = crr.decided_by
       LEFT JOIN enrollments request_e ON request_e.enrollment_id = crr.enrollment_id
       LEFT JOIN enrollments fallback_e
         ON fallback_e.student_id = crr.student_id
        AND fallback_e.offering_id = crr.offering_id
        AND fallback_e.registration_status <> 'dropped'
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = COALESCE(request_e.enrollment_id, fallback_e.enrollment_id)
       WHERE crr.request_type IN ('retake', 'improvement')
         AND co.batch_semester_id IN (${placeholders})
       ORDER BY crr.requested_at DESC`,
      semesterIds
    );

    return send(res, 200, true, "Retake/Improvement requests loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Retake approval section: prepare the approved retake/improvement attempt for tabulator work.
// When coordinator approves or rejects retake/improvement, this backend updates the request workflow.
export const decideRetakeRequest = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const { requestId } = req.params;
    const { decision } = req.body;
    if (!["approved", "rejected"].includes(decision)) {
      return send(res, 400, false, "Decision must be approved or rejected.");
    }

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT crr.*, co.batch_semester_id, c.course_type
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       WHERE crr.request_id = ? FOR UPDATE`,
      [requestId]
    );

    if (!request) {
      await connection.rollback();
      return send(res, 404, false, "Request not found.");
    }
    if (!["retake", "improvement"].includes(request.request_type)) {
      await connection.rollback();
      return send(res, 400, false, "Only retake or improvement requests can be decided here.");
    }
    if (request.status !== "pending") {
      await connection.rollback();
      return send(res, 400, false, "Only pending requests can be decided.");
    }

    const assignment = await ensureCoordinator(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) {
      await connection.rollback();
      return send(res, 403, false, "You are not the coordinator for this semester.");
    }

    if (decision === "approved") {
      await prepareRetakeImprovementEnrollment(connection, request, req.session.user.user_id);
    } else {
      await connection.execute(
        `UPDATE course_registration_requests
         SET status = 'rejected', decided_by = ?, decided_at = NOW()
         WHERE request_id = ?`,
        [req.session.user.user_id, requestId]
      );
    }

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: `retake_request_${decision}`,
      tableName: "course_registration_requests",
      recordId: requestId,
      newValue: { decision, request_type: request.request_type }
    });

    return send(res, 200, true, `Retake/Improvement request ${decision}.`);
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// When coordinator opens chairman-ready retake results, this backend loads tabulator-submitted attempts.
export const listRetakeForChairman = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const [coordSemesters] = await pool.execute(
      `SELECT batch_semester_id FROM exam_coordinator_assignments WHERE exam_coordinator_id = ?`,
      [teacher.teacher_id]
    );
    if (!coordSemesters.length) return send(res, 200, true, "No coordinator assignments.", []);

    const semesterIds = coordSemesters.map((s) => s.batch_semester_id);
    const placeholders = semesterIds.map(() => "?").join(",");

    const [rows] = await pool.execute(
      `SELECT crr.request_id, crr.student_id, crr.offering_id, crr.request_type,
              crr.status, crr.requested_at, crr.decided_at,
              COALESCE(crr.enrollment_id, fallback_e.enrollment_id) AS enrollment_id,
              crr.chairman_status, crr.tabulator_submitted_at,
              u.name AS student_name, s.registration_no, s.exam_roll,
              c.course_code, c.course_title, c.course_type,
              bs.semester, b.batch_name, b.session,
              fm.first_examiner_mark, fm.second_examiner_mark,
              fm.third_examiner_mark, fm.is_third_examiner_required,
              fm.difference_value, fm.difference_percentage,
              fm.grand_total AS tabulated_total,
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
         AND crr.tabulator_submitted_at IS NOT NULL
         AND (crr.chairman_status IS NULL OR crr.chairman_status = 'pending_chairman')
         AND co.batch_semester_id IN (${placeholders})
       ORDER BY crr.tabulator_submitted_at DESC`,
      semesterIds
    );

    return send(res, 200, true, "Retake/Improvement requests ready for verification loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When coordinator clicks Send to Chairman for retake/improvement, this backend marks it pending chairman approval.
export const sendRetakeToChairman = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const { requestId } = req.params;

    const [[request]] = await pool.execute(
      `SELECT crr.*, co.batch_semester_id
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       WHERE crr.request_id = ?`,
      [requestId]
    );

    if (!request) return send(res, 404, false, "Request not found.");
    if (!["retake", "improvement"].includes(request.request_type)) {
      return send(res, 400, false, "Only retake or improvement requests can be sent to chairman.");
    }
    if (request.status !== "approved" || !request.tabulator_submitted_at) {
      return send(res, 400, false, "Tabulator must submit marks before sending to chairman.");
    }
    if (request.chairman_status === "pending_chairman") {
      return send(res, 400, false, "Already sent to chairman.");
    }
    if (request.chairman_status === "published") {
      return send(res, 400, false, "This result has already been published.");
    }

    const assignment = await ensureCoordinator(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) return send(res, 403, false, "You are not the coordinator for this semester.");

    await pool.execute(
      `UPDATE course_registration_requests
       SET chairman_status = 'pending_chairman'
       WHERE request_id = ?`,
      [requestId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "retake_sent_to_chairman",
      tableName: "course_registration_requests",
      recordId: requestId,
      newValue: { chairman_status: "pending_chairman" }
    });

    return send(res, 200, true, "Sent to chairman for approval.");
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Retake verification section: coordinator reviews submitted marks and sends them to chairman.
// When coordinator verifies retake/improvement result, this backend sends it to chairman approval.
export const verifyRetakeResult = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const { requestId } = req.params;

    await connection.beginTransaction();

    const [[request]] = await connection.execute(
      `SELECT crr.*, co.batch_semester_id
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       WHERE crr.request_id = ? FOR UPDATE`,
      [requestId]
    );

    if (!request) {
      await connection.rollback();
      return send(res, 404, false, "Request not found.");
    }
    if (!["retake", "improvement"].includes(request.request_type)) {
      await connection.rollback();
      return send(res, 400, false, "Only retake or improvement requests can be verified here.");
    }
    if (request.status !== "approved" || !request.tabulator_submitted_at) {
      await connection.rollback();
      return send(res, 400, false, "Tabulator must submit marks before sending to chairman.");
    }
    if (request.chairman_status === "pending_chairman") {
      await connection.rollback();
      return send(res, 400, false, "Already sent to chairman.");
    }
    if (request.chairman_status === "published") {
      await connection.rollback();
      return send(res, 400, false, "This result has already been published.");
    }

    const assignment = await ensureCoordinator(teacher.teacher_id, request.batch_semester_id);
    if (!assignment) {
      await connection.rollback();
      return send(res, 403, false, "You are not the coordinator for this semester.");
    }

    await connection.execute(
      `UPDATE course_registration_requests
       SET chairman_status = 'pending_chairman'
       WHERE request_id = ?`,
      [requestId]
    );

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "retake_sent_to_chairman",
      tableName: "course_registration_requests",
      recordId: requestId,
      newValue: { chairman_status: "pending_chairman", request_type: request.request_type }
    });

    return send(
      res,
      200,
      true,
      "Retake/Improvement result sent to chairman for approval.",
      { chairman_status: "pending_chairman", request_type: request.request_type }
    );
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};
