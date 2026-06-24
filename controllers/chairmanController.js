import pool from "../config/db.js";
import { getTeacherProfile } from "./teacherController.js";
import { logAudit } from "../services/auditService.js";
import { publishRetakeImprovementResult } from "../services/retakeWorkflowService.js";
import {
  chairmanCanReadBatch,
  chairmanCanReadBatchSemester,
  getChairmanPublishedResultOptions,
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

const getActiveChairmanDepartments = async (teacherId) => {
  const [rows] = await pool.execute(
    `SELECT ca.*, d.department_name, d.department_code
     FROM chairman_assignments ca
     JOIN departments d ON d.department_id = ca.department_id
     WHERE ca.chairman_id = ? AND ca.is_active = TRUE`,
    [teacherId]
  );
  return rows;
};

// When chairman opens the dashboard, this backend loads active department assignments.
export const chairmanAssignments = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const rows = await getActiveChairmanDepartments(teacher.teacher_id);
    return send(res, 200, true, "Chairman assignments loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When chairman opens result approval list, this backend loads generated results for their departments.
export const chairmanResults = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const departments = await getActiveChairmanDepartments(teacher.teacher_id);
    if (!departments.length) return send(res, 200, true, "No chairman assignments found.", []);

    const departmentIds = departments.map((row) => row.department_id);
    const placeholders = departmentIds.map(() => "?").join(",");
    const [rows] = await pool.execute(
      `SELECT rb.*, bs.semester, bs.academic_status,
              b.batch_name, b.session, d.department_code, d.department_name,
              u.name AS coordinator_name
       FROM result_batch rb
       JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       JOIN teachers ct ON ct.teacher_id = rb.coordinator_id
       JOIN users u ON u.user_id = ct.user_id
       WHERE d.department_id IN (${placeholders})
       ORDER BY rb.generated_at DESC`,
      departmentIds
    );

    return send(res, 200, true, "Chairman results loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When chairman opens Published Result Ranking, this backend loads allowed batch and semester filters.

export const chairmanPublishedResultOptions = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const departments = await getActiveChairmanDepartments(teacher.teacher_id);
    const departmentIds = departments.map((row) => row.department_id);
    const data = await getChairmanPublishedResultOptions(departmentIds);
    return send(res, 200, true, "Published result options loaded.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When chairman changes ranking filters, this backend loads department-safe published rankings.
export const chairmanPublishedResults = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const departments = await getActiveChairmanDepartments(teacher.teacher_id);
    const departmentIds = departments.map((row) => row.department_id);
    const batchId = toId(req.query.batch_id);
    const batchSemesterId = req.query.batch_semester_id === "overall"
      ? null
      : toId(req.query.batch_semester_id);
    const viewType = req.query.view_type === "rank" ? "rank" : "roll";

    if (!batchId) return send(res, 400, false, "Valid batch is required.");

    if (batchSemesterId) {
      const allowedSemester = await chairmanCanReadBatchSemester(departmentIds, batchSemesterId);
      if (!allowedSemester) return send(res, 403, false, "You are not the chairman for this batch semester.");

      const data = await getSemesterPublishedResultRanking({
        batchId,
        batchSemesterId,
        viewType
      });
      return send(res, 200, true, "Published semester result loaded.", data);
    }

    const allowedBatch = await chairmanCanReadBatch(departmentIds, batchId);
    if (!allowedBatch) return send(res, 403, false, "You are not the chairman for this batch.");

    const data = await getOverallPublishedResultRanking({ batchId, viewType });
    return send(res, 200, true, "Published overall result loaded.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When chairman clicks Approve or Reject result, this backend records the publication decision.
export const decideResultPublication = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { resultBatchId } = req.params;
    const { decision } = req.body;
    if (!["approved", "rejected"].includes(decision)) {
      return send(res, 400, false, "Decision must be approved or rejected.");
    }

    const [[resultBatch]] = await pool.execute(
      `SELECT rb.*, b.department_id
       FROM result_batch rb
       JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       WHERE rb.result_batch_id = ?`,
      [resultBatchId]
    );
    if (!resultBatch) return send(res, 404, false, "Result batch not found.");

    const departments = await getActiveChairmanDepartments(teacher.teacher_id);
    const allowed = departments.some((row) => Number(row.department_id) === Number(resultBatch.department_id));
    if (!allowed) return send(res, 403, false, "You are not the chairman for this result.");

    if (resultBatch.status !== "pending_chairman_approval") {
      return send(res, 400, false, "Only pending chairman approval results can be decided.");
    }

    await pool.execute(
      `UPDATE result_batch
       SET status = ?, approved_by = ?, approved_at = NOW(), chairman_id = ?
       WHERE result_batch_id = ?`,
      [decision, teacher.teacher_id, teacher.teacher_id, resultBatchId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: `chairman_${decision}`,
      tableName: "result_batch",
      recordId: resultBatchId,
      newValue: { decision }
    });
    return send(res, 200, true, `Result ${decision} by chairman.`);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Retake / Improvement Workflow — Chairman


// When chairman opens retake/improvement approvals, this backend loads pending department requests.
export const chairmanRetakeRequests = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const departments = await getActiveChairmanDepartments(teacher.teacher_id);
    if (!departments.length) return send(res, 200, true, "No chairman assignments.", []);

    const departmentIds = departments.map((d) => d.department_id);
    const placeholders = departmentIds.map(() => "?").join(",");

    const [rows] = await pool.execute(
      `SELECT crr.request_id, crr.student_id, crr.offering_id, crr.request_type,
              crr.status, crr.requested_at, crr.decided_at,
              crr.enrollment_id, crr.chairman_status, crr.tabulator_submitted_at,
              crr.capped_total_marks, crr.capped_letter_grade, crr.capped_grade_point,
              u.name AS student_name, s.registration_no, s.exam_roll,
              c.course_code, c.course_title, c.course_type, c.credit,
              bs.semester, b.batch_name, b.session,
              d.department_code, d.department_name,
              fm.first_examiner_mark, fm.second_examiner_mark, fm.grand_total AS tabulated_total,
              cm.overall_assessment_mark
       FROM course_registration_requests crr
       JOIN students s ON s.student_id = crr.student_id
       JOIN users u ON u.user_id = s.user_id
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       LEFT JOIN enrollments e ON e.enrollment_id = crr.enrollment_id
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       WHERE crr.request_type IN ('retake', 'improvement')
         AND crr.chairman_status = 'pending_chairman'
         AND d.department_id IN (${placeholders})
       ORDER BY crr.tabulator_submitted_at DESC`,
      departmentIds
    );

    return send(res, 200, true, "Retake/Improvement chairman requests loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When chairman approves or rejects retake/improvement result, this backend publishes or rejects it.
export const decideRetakeResult = async (req, res) => {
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
      `SELECT crr.*, c.course_type, c.credit,
              d.department_id
       FROM course_registration_requests crr
       JOIN course_offerings co ON co.offering_id = crr.offering_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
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
    if (request.chairman_status !== "pending_chairman") {
      await connection.rollback();
      return send(res, 400, false, "Only pending chairman requests can be decided.");
    }

    // Verify chairman is for this department
    const departments = await getActiveChairmanDepartments(teacher.teacher_id);
    const allowed = departments.some((d) => Number(d.department_id) === Number(request.department_id));
    if (!allowed) {
      await connection.rollback();
      return send(res, 403, false, "You are not the chairman for this department.");
    }

    if (decision === "rejected") {
      await connection.execute(
        `UPDATE course_registration_requests
         SET chairman_status = 'chairman_rejected',
             chairman_decided_by = ?,
             chairman_decided_at = NOW()
         WHERE request_id = ?`,
        [req.session.user.user_id, requestId]
      );
      await connection.commit();

      await logAudit({
        userId: req.session.user.user_id,
        actionType: "retake_chairman_rejected",
        tableName: "course_registration_requests",
        recordId: requestId,
        newValue: { decision: "rejected" }
      });
      return send(res, 200, true, "Retake/Improvement request rejected by chairman.");
    }

    // ── APPROVED PATH

    const data = await publishRetakeImprovementResult(
      connection,
      requestId,
      req.session.user.user_id,
      teacher.teacher_id
    );

    await connection.commit();

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "retake_chairman_approved",
      tableName: "course_registration_requests",
      recordId: requestId,
      newValue: {
        decision: "approved",
        result_updated: data.result_updated,
        previous_total_marks: data.previous_total_marks,
        attempted_total_marks: data.attempted_total_marks,
        effective_attempt_total_marks: data.effective_attempt_total_marks,
        published_total_marks: data.total_marks,
        letter_grade: data.letter_grade,
        request_type: data.request_type
      }
    });

    return send(
      res,
      200,
      true,
      data.result_updated
        ? data.request_type === "improvement"
          ? "Improvement approved and published with the 69 mark cap applied."
          : "Retake approved and published."
        : "Approved, but the published result was kept unchanged because the new mark was not higher.",
      data
    );

  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};
