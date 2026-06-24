import pool from "../config/db.js";
import { logAudit } from "../services/auditService.js";
import {
  calculateOverallAssessment,
  validateFinalMark
} from "../services/gradeService.js";
import { ensureComponentMarkWorkflowColumns } from "../services/componentMarkWorkflowService.js";

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data
  });
};

const isMarkChanged = (markValue, dbValue) => {
  if (markValue === undefined) return false;
  const normalizedMark = (markValue === null || markValue === "" || markValue === undefined) ? null : Number(markValue);
  const normalizedDb = (dbValue === null || dbValue === "" || dbValue === undefined) ? null : Number(dbValue);
  return normalizedMark !== normalizedDb;
};

const normalizeOptionalMark = (value) => (
  value === undefined || value === null || value === "" ? null : Number(value)
);

const pickNextMark = (mark, field, existing) => (
  mark[field] === undefined ? normalizeOptionalMark(existing?.[field]) : normalizeOptionalMark(mark[field])
);

const validateDraftComponentMarks = (courseType, mark = {}, existing = null) => {
  const checks = [
    ["attendance_mark", 0, 10, "Attendance"]
  ];
  if (courseType === "lab") {
    checks.push(["continuous_lab_performance_mark", 0, 45, "Continuous lab performance"]);
  } else {
    checks.push(["ct_mark", 0, 10, "CT mark"]);
    checks.push(["mid_mark", 0, 20, "Mid mark"]);
  }

  for (const [field, min, max, label] of checks) {
    if (!isMarkChanged(mark[field], existing?.[field])) continue;
    const value = normalizeOptionalMark(mark[field]);
    if (value === null || Number.isNaN(value)) return `${label} must be a valid number.`;
    if (value < min || value > max) return `${label} must be between ${min} and ${max}.`;
  }

  return null;
};

const componentSubmittedCondition = `
  cm.attendance_submitted = TRUE
  AND (
    (cm.ct_mark IS NOT NULL AND cm.mid_mark IS NOT NULL AND cm.ct_submitted = TRUE AND cm.mid_submitted = TRUE)
    OR (cm.continuous_lab_performance_mark IS NOT NULL AND cm.lab_performance_submitted = TRUE)
  )
`;

const componentLockedCondition = `
  cm.attendance_locked = TRUE
  AND (
    (cm.ct_mark IS NOT NULL AND cm.mid_mark IS NOT NULL AND cm.ct_locked = TRUE AND cm.mid_locked = TRUE)
    OR (cm.continuous_lab_performance_mark IS NOT NULL AND cm.lab_performance_locked = TRUE)
  )
`;

const componentCompletionSql = `
  cm.is_submitted = CASE WHEN ${componentSubmittedCondition} THEN TRUE ELSE FALSE END,
  cm.is_locked = CASE WHEN ${componentLockedCondition} THEN TRUE ELSE FALSE END
`;

// When teacher dashboards need identity, this backend loads the teacher profile.
export const getTeacherProfile = async (userId) => {
  const [rows] = await pool.execute(
    `SELECT t.teacher_id, t.department_id, t.designation, u.name, u.email
     FROM teachers t
     JOIN users u ON u.user_id = t.user_id
     WHERE t.user_id = ?
     LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
};

// Course teacher guard: confirm the logged-in teacher owns the target offering.
const ensureCourseTeacher = async (teacherId, offeringId) => {
  const [rows] = await pool.execute(
    `SELECT co.*, c.course_type, c.course_code, c.course_title
     FROM course_offerings co
     JOIN courses c ON c.course_id = co.course_id
     WHERE co.offering_id = ? AND co.course_teacher_id = ?
     LIMIT 1`,
    [offeringId, teacherId]
  );
  return rows[0] || null;
};

// Deadline guard: block normal teacher edits after the coordinator deadline passes.
const ensureDeadlineOpen = async (offeringId) => {
  const [[deadline]] = await pool.execute(
    `SELECT DATE_FORMAT(deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at FROM mark_submission_deadlines WHERE offering_id = ?`,
    [offeringId]
  );
  if (!deadline || !deadline.deadline_at) return null;
  const deadlineDate = new Date(deadline.deadline_at.replace(" ", "T"));
  return deadlineDate > new Date()
    ? null
    : "Final marks deadline has passed. Tabulators can enter first examiner marks after the deadline.";
};

// When teacher opens the dashboard, this backend checks which role cards should appear.
export const responsibilities = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const [[courseTeacher]] = await pool.execute(
      `SELECT COUNT(*) AS total FROM course_offerings WHERE course_teacher_id = ?`,
      [teacher.teacher_id]
    );
    const [[tabulator]] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM tabulators
       WHERE tabulator_1_id = ? OR tabulator_2_id = ?`,
      [teacher.teacher_id, teacher.teacher_id]
    );
    const [[coordinator]] = await pool.execute(
      `SELECT COUNT(*) AS total FROM exam_coordinator_assignments WHERE exam_coordinator_id = ?`,
      [teacher.teacher_id]
    );
    const [[chairman]] = await pool.execute(
      `SELECT COUNT(*) AS total FROM chairman_assignments WHERE chairman_id = ? AND is_active = TRUE`,
      [teacher.teacher_id]
    );

    return send(res, 200, true, "Teacher responsibilities loaded.", {
      teacher,
      responsibilities: {
        courseTeacher: courseTeacher.total > 0,
        tabulator: tabulator.total > 0,
        coordinator: coordinator.total > 0,
        chairman: chairman.total > 0
      }
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When teacher opens Course Teacher page, this backend loads assigned courses.
export const assignedCourses = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");

    const [rows] = await pool.execute(
      `SELECT co.*, c.course_code, c.course_title, c.course_type, c.credit,
              bs.semester, bs.academic_status, b.batch_name, b.session,
              d.department_code,
              DATE_FORMAT(msd.deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at
       FROM course_offerings co
       JOIN courses c ON c.course_id = co.course_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       LEFT JOIN mark_submission_deadlines msd ON msd.offering_id = co.offering_id
       WHERE co.course_teacher_id = ?
       ORDER BY co.created_at DESC`,
      [teacher.teacher_id]
    );
    return send(res, 200, true, "Assigned courses loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When teacher selects a course, this backend loads enrolled students and mark status.
export const offeringStudents = async (req, res) => {
  try {
    await ensureComponentMarkWorkflowColumns();
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const offering = await ensureCourseTeacher(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned to this course offering.");

    // Fetch the current deadline for this offering (may have been set after page load)
    const [[deadlineRow]] = await pool.execute(
      `SELECT DATE_FORMAT(deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at FROM mark_submission_deadlines WHERE offering_id = ?`,
      [offeringId]
    );
    offering.deadline_at = deadlineRow?.deadline_at || null;

    const [rows] = await pool.execute(
      `SELECT e.enrollment_id, s.student_id, s.registration_no, s.exam_roll,
              u.name AS student_name,
              cm.component_mark_id, cm.attendance_mark, cm.ct_mark, cm.mid_mark,
              cm.continuous_lab_performance_mark, cm.overall_assessment_mark,
              cm.is_submitted, cm.is_locked,
              COALESCE(cm.attendance_submitted, FALSE) AS attendance_submitted,
              COALESCE(cm.attendance_locked, FALSE) AS attendance_locked,
              COALESCE(cm.ct_submitted, FALSE) AS ct_submitted,
              COALESCE(cm.ct_locked, FALSE) AS ct_locked,
              COALESCE(cm.mid_submitted, FALSE) AS mid_submitted,
              COALESCE(cm.mid_locked, FALSE) AS mid_locked,
              COALESCE(cm.lab_performance_submitted, FALSE) AS lab_performance_submitted,
              COALESCE(cm.lab_performance_locked, FALSE) AS lab_performance_locked,
              fm.final_mark_id, fm.first_examiner_mark,
              fm.first_examiner_submitted, fm.first_examiner_locked,
              EXISTS(
                SELECT 1 FROM unlock_requests ur
                WHERE ur.reference_type = 'component_mark'
                  AND ur.reference_id = cm.component_mark_id
                  AND ur.status = 'approved'
              ) AND COALESCE(cm.is_locked, FALSE) = FALSE AS component_unlocked,
              EXISTS(
                SELECT 1 FROM unlock_requests ur
                WHERE ur.reference_type = 'final_mark'
                  AND ur.reference_id = fm.final_mark_id
                  AND ur.status = 'approved'
              ) AND COALESCE(fm.first_examiner_locked, FALSE) = FALSE AS final_unlocked
       FROM enrollments e
       JOIN students s ON s.student_id = e.student_id
       JOIN users u ON u.user_id = s.user_id
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       WHERE e.offering_id = ? AND e.registration_status <> 'dropped'
       ORDER BY s.exam_roll`,
      [offeringId]
    );

    return send(res, 200, true, "Course students loaded.", { offering, students: rows });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};


// Component mark section: save teacher-entered component marks while honoring locks and deadlines.
// When teacher clicks Save Component Marks, this backend saves draft attendance, CT, mid, or lab marks.
export const saveComponentMarks = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureComponentMarkWorkflowColumns();
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { marks = [] } = req.body;
    const offering = await ensureCourseTeacher(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned to this course offering.");
    if (!Array.isArray(marks) || !marks.length) return send(res, 400, false, "Marks list is required.");

    const deadlineError = await ensureDeadlineOpen(offeringId);
    if (deadlineError) {
      // If deadline has passed, check if there's any approved unlock request for component marks in this offering
      const [[unlockReq]] = await connection.execute(
        `SELECT ur.unlock_request_id FROM unlock_requests ur
         JOIN component_marks cm ON cm.component_mark_id = ur.reference_id
         JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
         WHERE ur.reference_type = 'component_mark' AND e.offering_id = ? AND ur.status = 'approved'
         LIMIT 1`,
        [offeringId]
      );
      if (!unlockReq) {
        return send(res, 403, false, deadlineError);
      }
    }

    const [[deadlineRow]] = await connection.execute(
      `SELECT DATE_FORMAT(deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at FROM mark_submission_deadlines WHERE offering_id = ?`,
      [offeringId]
    );
    const currentDeadline = deadlineRow?.deadline_at || null;
    const deadlineDate = currentDeadline ? new Date(currentDeadline.replace(" ", "T")) : null;
    const deadlinePassed = deadlineDate && deadlineDate <= new Date();

    await connection.beginTransaction();
    for (const mark of marks) {
      const [[existing]] = await connection.execute(
        `SELECT cm.*, e.offering_id
         FROM component_marks cm
         JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
         WHERE cm.enrollment_id = ? AND e.offering_id = ? AND e.registration_status <> 'dropped'`,
        [mark.enrollment_id, offeringId]
      );

      const isChanged =
        isMarkChanged(mark.attendance_mark, existing?.attendance_mark) ||
        (offering.course_type === "theory" && isMarkChanged(mark.ct_mark, existing?.ct_mark)) ||
        (offering.course_type === "theory" && isMarkChanged(mark.mid_mark, existing?.mid_mark)) ||
        (offering.course_type === "lab" && isMarkChanged(mark.continuous_lab_performance_mark, existing?.continuous_lab_performance_mark));

      if (existing?.is_locked) {
        if (isChanged) {
          throw new Error(`Component marks are locked for enrollment ${mark.enrollment_id}.`);
        } else {
          continue;
        }
      }

      if (!isChanged) {
        continue;
      }

      const attendanceChanged = isMarkChanged(mark.attendance_mark, existing?.attendance_mark);
      const ctChanged = offering.course_type === "theory" && isMarkChanged(mark.ct_mark, existing?.ct_mark);
      const midChanged = offering.course_type === "theory" && isMarkChanged(mark.mid_mark, existing?.mid_mark);
      const labChanged = offering.course_type === "lab" && isMarkChanged(mark.continuous_lab_performance_mark, existing?.continuous_lab_performance_mark);

      if (
        (attendanceChanged && existing?.attendance_locked) ||
        (ctChanged && existing?.ct_locked) ||
        (midChanged && existing?.mid_locked) ||
        (labChanged && existing?.lab_performance_locked)
      ) {
        throw new Error(`Submitted component marks are locked for enrollment ${mark.enrollment_id}.`);
      }

      if (deadlinePassed) {
        if (!existing) {
          throw new Error("Deadline has passed. Cannot create new marks entry.");
        }
        const [[studentUnlock]] = await connection.execute(
          `SELECT unlock_request_id FROM unlock_requests
           WHERE reference_type = 'component_mark' AND reference_id = ? AND status = 'approved'
           LIMIT 1`,
          [existing.component_mark_id]
        );
        if (!studentUnlock) {
          throw new Error(`Deadline has passed. Marks for enrollment ${mark.enrollment_id} are not unlocked.`);
        }
      }

      if (attendanceChanged && !offering.is_class_completed) {
        throw new Error("Attendance can only be updated after class completion.");
      }

      const validation = validateDraftComponentMarks(offering.course_type, mark, existing);
      if (validation) throw new Error(validation);

      const nextMarks = {
        attendance_mark: pickNextMark(mark, "attendance_mark", existing),
        ct_mark: offering.course_type === "theory" ? pickNextMark(mark, "ct_mark", existing) : null,
        mid_mark: offering.course_type === "theory" ? pickNextMark(mark, "mid_mark", existing) : null,
        continuous_lab_performance_mark: offering.course_type === "lab" ? pickNextMark(mark, "continuous_lab_performance_mark", existing) : null
      };
      const overall = calculateOverallAssessment(offering.course_type, nextMarks);
      const values = [
        mark.enrollment_id,
        nextMarks.attendance_mark,
        nextMarks.ct_mark,
        nextMarks.mid_mark,
        nextMarks.continuous_lab_performance_mark,
        overall,
        teacher.teacher_id
      ];

      await connection.execute(
        `INSERT INTO component_marks
          (enrollment_id, attendance_mark, ct_mark, mid_mark,
           continuous_lab_performance_mark, overall_assessment_mark, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           attendance_mark = VALUES(attendance_mark),
           ct_mark = VALUES(ct_mark),
           mid_mark = VALUES(mid_mark),
           continuous_lab_performance_mark = VALUES(continuous_lab_performance_mark),
           overall_assessment_mark = VALUES(overall_assessment_mark),
           updated_by = VALUES(updated_by),
           updated_at = NOW()`,
        values
      );
    }

    await connection.execute(
      `UPDATE course_offerings SET status = 'mark_entry' WHERE offering_id = ?`,
      [offeringId]
    );

    await connection.commit();
    await logAudit({
      userId: req.session.user.user_id,
      actionType: "component_mark_entry",
      tableName: "component_marks",
      recordId: offeringId,
      newValue: { offeringId, count: marks.length }
    });
    return send(res, 200, true, "Component marks saved successfully.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// Component submission section: validate completeness, then lock component marks for the offering.
// When teacher clicks Submit Attendance or Submit CT/Mid, this backend locks submitted component marks.
export const submitComponentMarks = async (req, res) => {
  try {
    await ensureComponentMarkWorkflowColumns();
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const scope = ["attendance", "coursework", "all"].includes(req.body.scope)
      ? req.body.scope
      : "all";
    const offering = await ensureCourseTeacher(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned to this course offering.");

    if ((scope === "attendance" || scope === "all") && !offering.is_class_completed) {
      return send(res, 400, false, "Attendance can only be submitted after class completion.");
    }

    const missingCondition = scope === "attendance"
      ? `cm.component_mark_id IS NULL OR cm.attendance_mark IS NULL`
      : scope === "coursework"
        ? `cm.component_mark_id IS NULL
           OR (? = 'theory' AND (cm.ct_mark IS NULL OR cm.mid_mark IS NULL))
           OR (? = 'lab' AND cm.continuous_lab_performance_mark IS NULL)`
        : `cm.component_mark_id IS NULL
           OR cm.attendance_mark IS NULL
           OR (? = 'theory' AND (cm.ct_mark IS NULL OR cm.mid_mark IS NULL))
           OR (? = 'lab' AND cm.continuous_lab_performance_mark IS NULL)`;
    const missingParams = scope === "attendance"
      ? [offeringId]
      : [offeringId, offering.course_type, offering.course_type];

    const [[missing]] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM enrollments e
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       WHERE e.offering_id = ?
         AND e.registration_status <> 'dropped'
         AND (${missingCondition})`,
      missingParams
    );
    if (missing.total > 0) {
      const label = scope === "attendance"
        ? "attendance marks"
        : scope === "coursework" && offering.course_type === "lab"
          ? "lab performance marks"
          : scope === "coursework"
            ? "CT and Mid marks"
            : "component marks";
      return send(res, 400, false, `All enrolled students must have ${label} before submission.`);
    }

    const setFlags = scope === "attendance"
      ? `cm.attendance_submitted = TRUE,
         cm.attendance_locked = TRUE`
      : scope === "coursework" && offering.course_type === "lab"
        ? `cm.lab_performance_submitted = TRUE,
           cm.lab_performance_locked = TRUE`
        : scope === "coursework"
          ? `cm.ct_submitted = TRUE,
             cm.ct_locked = TRUE,
             cm.mid_submitted = TRUE,
             cm.mid_locked = TRUE`
          : offering.course_type === "lab"
            ? `cm.attendance_submitted = TRUE,
               cm.attendance_locked = TRUE,
               cm.lab_performance_submitted = TRUE,
               cm.lab_performance_locked = TRUE`
            : `cm.attendance_submitted = TRUE,
               cm.attendance_locked = TRUE,
               cm.ct_submitted = TRUE,
               cm.ct_locked = TRUE,
               cm.mid_submitted = TRUE,
               cm.mid_locked = TRUE`;

    await pool.execute(
      `UPDATE component_marks cm
       JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
       SET ${setFlags}
       WHERE e.offering_id = ?`,
      [offeringId]
    );

    await pool.execute(
      `UPDATE component_marks cm
       JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
       SET ${componentCompletionSql},
           cm.submitted_at = CASE
             WHEN ${componentSubmittedCondition} THEN COALESCE(cm.submitted_at, NOW())
             ELSE cm.submitted_at
           END
       WHERE e.offering_id = ?`,
      [offeringId]
    );

    const [[incomplete]] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM enrollments e
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
       WHERE e.offering_id = ?
         AND e.registration_status <> 'dropped'
         AND (cm.component_mark_id IS NULL OR cm.is_submitted = FALSE)`,
      [offeringId]
    );

    await pool.execute(
      `UPDATE course_offerings
       SET status = ?
       WHERE offering_id = ?`,
      [Number(incomplete.total) === 0 ? "submitted" : "mark_entry", offeringId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "component_mark_lock",
      tableName: "component_marks",
      recordId: offeringId,
      newValue: { offeringId, scope }
    });
    const message = scope === "attendance"
      ? "Attendance marks submitted and locked."
      : scope === "coursework" && offering.course_type === "lab"
        ? "Lab performance marks submitted and locked."
        : scope === "coursework"
          ? "CT and Mid marks submitted and locked."
          : "Component marks submitted and locked.";
    return send(res, 200, true, message);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Final mark section: save first examiner marks before publication with unlock-aware validation.
// When teacher clicks Save Final Marks, this backend saves first examiner final marks.
export const saveFirstExaminerMarks = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const { marks = [] } = req.body;
    const offering = await ensureCourseTeacher(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned to this course offering.");
    if (!Array.isArray(marks) || !marks.length) return send(res, 400, false, "Marks list is required.");

    const [[deadlineRow]] = await connection.execute(
      `SELECT DATE_FORMAT(deadline_at, '%Y-%m-%d %H:%i:%s') AS deadline_at FROM mark_submission_deadlines WHERE offering_id = ?`,
      [offeringId]
    );
    const currentDeadline = deadlineRow?.deadline_at || null;
    const deadlineDate = currentDeadline ? new Date(currentDeadline.replace(" ", "T")) : null;
    const deadlinePassed = deadlineDate && deadlineDate <= new Date();

    await connection.beginTransaction();
    for (const mark of marks) {
      const [[existing]] = await connection.execute(
        `SELECT fm.*
         FROM final_exam_marks fm
         JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
         WHERE fm.enrollment_id = ? AND e.offering_id = ? AND e.registration_status <> 'dropped'`,
        [mark.enrollment_id, offeringId]
      );

      const isChanged = isMarkChanged(mark.first_examiner_mark, existing?.first_examiner_mark);

      if (existing?.first_examiner_locked) {
        if (isChanged) {
          throw new Error(`First examiner mark is locked for enrollment ${mark.enrollment_id}.`);
        } else {
          continue;
        }
      }

      if (!isChanged) {
        continue;
      }

      const validation = validateFinalMark(offering.course_type, mark.first_examiner_mark);
      if (validation) throw new Error(validation);

      if (deadlinePassed) {
        if (!existing) {
          throw new Error("Deadline has passed. Cannot create new final mark entry.");
        }
        const [[studentUnlock]] = await connection.execute(
          `SELECT unlock_request_id FROM unlock_requests
           WHERE reference_type = 'final_mark' AND reference_id = ? AND status = 'approved'
           LIMIT 1`,
          [existing.final_mark_id]
        );
        if (!studentUnlock) {
          throw new Error(`Deadline has passed. Final marks for enrollment ${mark.enrollment_id} are not unlocked.`);
        }
      }

      await connection.execute(
        `INSERT INTO final_exam_marks
          (enrollment_id, first_examiner_mark, first_examiner_entered_by)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           first_examiner_mark = VALUES(first_examiner_mark),
           first_examiner_entered_by = VALUES(first_examiner_entered_by),
           is_finalized = FALSE,
           finalized_by = NULL,
           finalized_at = NULL`,
        [mark.enrollment_id, mark.first_examiner_mark, teacher.teacher_id]
      );
    }

    await connection.commit();
    await logAudit({
      userId: req.session.user.user_id,
      actionType: "first_examiner_mark_entry",
      tableName: "final_exam_marks",
      recordId: offeringId,
      newValue: { offeringId, count: marks.length }
    });
    return send(res, 200, true, "Final exam marks saved successfully.");
  } catch (error) {
    await connection.rollback();
    return send(res, 500, false, error.message);
  } finally {
    connection.release();
  }
};

// Final submission section: validate and lock first examiner marks for tabulation.
// When teacher clicks Submit and Lock Final, this backend locks first examiner marks.
export const submitFirstExaminerMarks = async (req, res) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const { offeringId } = req.params;
    const offering = await ensureCourseTeacher(teacher.teacher_id, offeringId);
    if (!offering) return send(res, 403, false, "You are not assigned to this course offering.");

    const deadlineError = await ensureDeadlineOpen(offeringId);
    if (deadlineError) {
      const [[unlockReq]] = await pool.execute(
        `SELECT ur.unlock_request_id FROM unlock_requests ur
         JOIN final_exam_marks fm ON fm.final_mark_id = ur.reference_id
         JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
         WHERE ur.reference_type = 'final_mark' AND e.offering_id = ? AND ur.status = 'approved'
         LIMIT 1`,
        [offeringId]
      );
      if (!unlockReq) {
        return send(res, 403, false, deadlineError);
      }
    }

    const [[missing]] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM enrollments e
       LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
       WHERE e.offering_id = ?
         AND e.registration_status <> 'dropped'
         AND (fm.final_mark_id IS NULL OR fm.first_examiner_mark IS NULL)`,
      [offeringId]
    );
    if (missing.total > 0) {
      return send(res, 400, false, "All enrolled students must have final marks before submission.");
    }

    await pool.execute(
      `UPDATE final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       SET fm.first_examiner_submitted = TRUE,
           fm.first_examiner_locked = TRUE,
           fm.first_examiner_submitted_at = NOW()
       WHERE e.offering_id = ?`,
      [offeringId]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "first_examiner_mark_lock",
      tableName: "final_exam_marks",
      recordId: offeringId,
      newValue: { offeringId }
    });
    return send(res, 200, true, "First examiner marks submitted and locked.");
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// Unlock reference guard: ensure the requested unlock belongs to the teacher's actual workload.
const unlockReferenceQuery = (teacherId, referenceType, referenceId, scope = "any") => {
  if (referenceType === "component_mark" && scope !== "tabulator") {
    return [
      `SELECT cm.component_mark_id
       FROM component_marks cm
       JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = co.batch_semester_id
       WHERE cm.component_mark_id = ?
         AND co.course_teacher_id = ?
       LIMIT 1`,
      [referenceId, teacherId]
    ];
  }

  if (referenceType === "final_mark") {
    const ownership =
      scope === "course_teacher"
        ? `co.course_teacher_id = ?`
        : scope === "tabulator"
          ? `(tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)`
          : `(co.course_teacher_id = ? OR tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)`;
    const params =
      scope === "course_teacher"
        ? [referenceId, teacherId]
        : scope === "tabulator"
          ? [referenceId, teacherId, teacherId]
          : [referenceId, teacherId, teacherId, teacherId];
    return [
      `SELECT fm.final_mark_id
       FROM final_exam_marks fm
       JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
       JOIN course_offerings co ON co.offering_id = e.offering_id
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = co.batch_semester_id
       LEFT JOIN tabulators tb ON tb.batch_semester_id = co.batch_semester_id
       WHERE fm.final_mark_id = ?
         AND ${ownership}
       LIMIT 1`,
      params
    ];
  }

  if (referenceType === "tabulation" && scope !== "course_teacher") {
    return [
      `SELECT tb.tabulator_id
       FROM tabulators tb
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = tb.batch_semester_id
       LEFT JOIN tabulation_status ts ON ts.batch_semester_id = tb.batch_semester_id
       WHERE (tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)
         AND (tb.batch_semester_id = ? OR ts.tabulation_status_id = ?)
       LIMIT 1`,
      [teacherId, teacherId, referenceId, referenceId]
    ];
  }

  if (referenceType === "result_batch" && scope === "any") {
    return [
      `SELECT rb.result_batch_id
       FROM result_batch rb
       JOIN exam_coordinator_assignments eca ON eca.batch_semester_id = rb.batch_semester_id
       WHERE rb.result_batch_id = ?
         AND eca.exam_coordinator_id = ?
       LIMIT 1`,
      [referenceId, teacherId]
    ];
  }

  return null;
};

const ensureUnlockReference = async (teacherId, referenceType, referenceId, scope = "any") => {
  const query = unlockReferenceQuery(teacherId, referenceType, referenceId, scope);
  if (!query) return false;
  const [rows] = await pool.execute(query[0], query[1]);
  return Boolean(rows[0]);
};

const listUnlockRequests = async (userId, teacherId, scope = "any") => {
  const filters = {
    course_teacher: `(
      (ur.reference_type = 'component_mark' AND EXISTS (
        SELECT 1
        FROM component_marks cm
        JOIN enrollments e ON e.enrollment_id = cm.enrollment_id
        JOIN course_offerings co ON co.offering_id = e.offering_id
        WHERE cm.component_mark_id = ur.reference_id
          AND co.course_teacher_id = ?
      ))
      OR
      (ur.reference_type = 'final_mark' AND EXISTS (
        SELECT 1
        FROM final_exam_marks fm
        JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
        JOIN course_offerings co ON co.offering_id = e.offering_id
        WHERE fm.final_mark_id = ur.reference_id
          AND co.course_teacher_id = ?
      ))
    )`,
    tabulator: `(
      (ur.reference_type = 'final_mark' AND EXISTS (
        SELECT 1
        FROM final_exam_marks fm
        JOIN enrollments e ON e.enrollment_id = fm.enrollment_id
        JOIN course_offerings co ON co.offering_id = e.offering_id
        JOIN tabulators tb ON tb.batch_semester_id = co.batch_semester_id
        WHERE fm.final_mark_id = ur.reference_id
          AND (tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)
      ))
      OR
      (ur.reference_type = 'tabulation' AND EXISTS (
        SELECT 1
        FROM tabulators tb
        LEFT JOIN tabulation_status ts ON ts.batch_semester_id = tb.batch_semester_id
        WHERE (tb.batch_semester_id = ur.reference_id OR ts.tabulation_status_id = ur.reference_id)
          AND (tb.tabulator_1_id = ? OR tb.tabulator_2_id = ?)
      ))
    )`
  };
  const filter = filters[scope];
  const params = scope === "course_teacher"
    ? [userId, teacherId, teacherId]
    : scope === "tabulator"
      ? [userId, teacherId, teacherId, teacherId, teacherId]
      : [userId];
  const [rows] = await pool.execute(
    `SELECT ur.*
     FROM unlock_requests ur
     WHERE ur.requested_by = ?
       ${filter ? `AND ${filter}` : ""}
     ORDER BY ur.requested_at DESC`,
    params
  );
  return rows;
};

// Unlock request section: let teachers ask the coordinator to reopen locked marks.
const createUnlockRequestForScope = async (req, res, scope = "any") => {
  try {
    const { reference_type, reference_id, reason } = req.body;
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    if (!reference_type || !reference_id || !reason) {
      return send(res, 400, false, "Reference type, reference id, and reason are required.");
    }
    if (!["component_mark", "final_mark", "tabulation", "result_batch"].includes(reference_type)) {
      return send(res, 400, false, "Invalid unlock reference type.");
    }
    const referenceId = Number(reference_id);
    if (!Number.isInteger(referenceId) || referenceId <= 0) {
      return send(res, 400, false, "Valid reference id is required.");
    }

    const validReference = await ensureUnlockReference(teacher.teacher_id, reference_type, referenceId, scope);
    if (!validReference) {
      return send(res, 403, false, "Unlock reference was not found for your assigned work or no coordinator is assigned.");
    }

    const [[duplicate]] = await pool.execute(
      `SELECT unlock_request_id
       FROM unlock_requests
       WHERE requested_by = ? AND reference_type = ? AND reference_id = ? AND status = 'pending'
       LIMIT 1`,
      [req.session.user.user_id, reference_type, referenceId]
    );
    if (duplicate) return send(res, 409, false, "A pending unlock request already exists for this item.");

    const [result] = await pool.execute(
      `INSERT INTO unlock_requests (requested_by, reference_type, reference_id, reason)
       VALUES (?, ?, ?, ?)`,
      [req.session.user.user_id, reference_type, referenceId, reason]
    );

    await logAudit({
      userId: req.session.user.user_id,
      actionType: "unlock_request",
      tableName: "unlock_requests",
      recordId: result.insertId,
      newValue: req.body
    });
    return send(res, 201, true, "Unlock request submitted.", {
      unlock_request_id: result.insertId
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When a teacher submits a general unlock request, this backend stores it for coordinator review.
export const createUnlockRequest = (req, res) => createUnlockRequestForScope(req, res);

// When course teacher clicks Submit Request, this backend stores the mark unlock request.
export const createCourseTeacherUnlockRequest = (req, res) => createUnlockRequestForScope(req, res, "course_teacher");

// When tabulator submits an unlock request, this backend stores the tabulation unlock request.
export const createTabulatorUnlockRequest = (req, res) => createUnlockRequestForScope(req, res, "tabulator");

const myUnlockRequestsForScope = async (req, res, forcedScope = null) => {
  try {
    const teacher = await getTeacherProfile(req.session.user.user_id);
    if (!teacher) return send(res, 404, false, "Teacher profile not found.");
    const scope = forcedScope || String(req.query.scope || "any");
    const rows = await listUnlockRequests(req.session.user.user_id, teacher.teacher_id, scope);
    return send(res, 200, true, "Unlock requests loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When teacher opens unlock request history, this backend loads their submitted requests.
export const myUnlockRequests = (req, res) => myUnlockRequestsForScope(req, res);

// When course teacher opens unlock request list, this backend loads course-teacher requests.
export const myCourseTeacherUnlockRequests = (req, res) => myUnlockRequestsForScope(req, res, "course_teacher");

// When tabulator opens unlock request list, this backend loads tabulator requests.
export const myTabulatorUnlockRequests = (req, res) => myUnlockRequestsForScope(req, res, "tabulator");
