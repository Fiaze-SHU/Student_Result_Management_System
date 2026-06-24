import { calculateTotalMark, round2 } from "./gradeService.js";
import {
  calculateFinalExamMark,
  checkThirdExaminerRequired
} from "./thirdExaminerService.js";

export const IMPROVEMENT_MARK_CAP = 69;

// Grade helper: resolve the grading row inside the current transaction context.
const getGradeWithConnection = async (connection, totalMarks) => {
  const gradeMark = Math.floor(Number(totalMarks || 0));
  const [rows] = await connection.execute(
    `SELECT letter_grade, grade_point
     FROM grading_system
     WHERE ? >= min_mark
       AND ? <= max_mark
     ORDER BY min_mark DESC
     LIMIT 1`,
    [gradeMark, gradeMark]
  );

  return rows[0] || { letter_grade: "F", grade_point: 0 };
};

// Mark reset helper: clear old examiner data before a fresh retake/improvement attempt starts.
const resetRetakeFinalMarks = async (connection, enrollmentId) => {
  await connection.execute(
    `INSERT INTO final_exam_marks
      (enrollment_id, first_examiner_locked, second_examiner_locked, is_finalized)
     VALUES (?, FALSE, FALSE, FALSE)
     ON DUPLICATE KEY UPDATE
       first_examiner_mark = NULL,
       first_examiner_submitted = FALSE,
       first_examiner_locked = FALSE,
       first_examiner_entered_by = NULL,
       first_examiner_submitted_at = NULL,
       second_examiner_mark = NULL,
       second_examiner_entered_by = NULL,
       second_examiner_locked = FALSE,
       second_examiner_entered_at = NULL,
       third_examiner_mark = NULL,
       third_examiner_entered_by = NULL,
       third_examiner_locked = FALSE,
       third_examiner_entered_at = NULL,
       difference_value = NULL,
       difference_percentage = NULL,
       is_third_examiner_required = FALSE,
       is_batch_third_examiner = FALSE,
       final_exam_average = NULL,
       final_exam_mark = NULL,
       grand_total = NULL,
       is_finalized = FALSE,
       finalized_by = NULL,
       finalized_at = NULL`,
    [enrollmentId]
  );
};

// Preparation section: make sure an approved retake/improvement request has a usable enrollment and mark rows.
// When coordinator approves retake/improvement, this service prepares enrollment and mark records.
export const prepareRetakeImprovementEnrollment = async (
  connection,
  request,
  decidedByUserId = null
) => {
  if (!request || !["retake", "improvement"].includes(request.request_type)) {
    throw new Error("Only retake or improvement requests can be prepared.");
  }

  const [[sameOfferingEnrollment]] = await connection.execute(
    `SELECT enrollment_id
     FROM enrollments
     WHERE student_id = ?
       AND offering_id = ?
       AND registration_status <> 'dropped'
     ORDER BY CASE WHEN registration_type = 'regular' THEN 0 ELSE 1 END, registered_at DESC
     LIMIT 1`,
    [request.student_id, request.offering_id]
  );

  const [[originalEnrollment]] = await connection.execute(
    `SELECT e.enrollment_id
     FROM enrollments e
     JOIN course_offerings source_co ON source_co.offering_id = e.offering_id
     JOIN course_offerings request_co ON request_co.course_id = source_co.course_id
     WHERE e.student_id = ?
       AND request_co.offering_id = ?
       AND e.registration_status <> 'dropped'
     ORDER BY CASE WHEN e.registration_type = 'regular' THEN 0 ELSE 1 END, e.registered_at DESC
     LIMIT 1`,
    [request.student_id, request.offering_id]
  );

  let enrollmentId = request.enrollment_id || sameOfferingEnrollment?.enrollment_id || null;

  if (enrollmentId) {
    await connection.execute(
      `UPDATE enrollments
       SET registration_status = 'registered',
           dropped_at = NULL
       WHERE enrollment_id = ?`,
      [enrollmentId]
    );
  } else {
    const [newEnrollment] = await connection.execute(
      `INSERT INTO enrollments
        (student_id, offering_id, registration_status, registration_type, retake_of_enrollment_id, registered_at)
       VALUES (?, ?, 'registered', ?, ?, NOW())`,
      [
        request.student_id,
        request.offering_id,
        request.request_type,
        originalEnrollment?.enrollment_id || null
      ]
    );
    enrollmentId = newEnrollment.insertId;
  }

  const sourceEnrollmentId = originalEnrollment?.enrollment_id || enrollmentId;
  const [[component]] = await connection.execute(
    `SELECT component_mark_id FROM component_marks WHERE enrollment_id = ?`,
    [enrollmentId]
  );

  if (!component && sourceEnrollmentId && Number(sourceEnrollmentId) !== Number(enrollmentId)) {
    await connection.execute(
      `INSERT INTO component_marks
        (enrollment_id, attendance_mark, ct_mark, mid_mark,
         continuous_lab_performance_mark, overall_assessment_mark,
         is_submitted, is_locked, updated_by, submitted_at)
       SELECT ?, attendance_mark, ct_mark, mid_mark,
         continuous_lab_performance_mark, overall_assessment_mark,
         is_submitted, FALSE, updated_by, submitted_at
       FROM component_marks
       WHERE enrollment_id = ?`,
      [enrollmentId, sourceEnrollmentId]
    );
  }

  await resetRetakeFinalMarks(connection, enrollmentId);

  const approvalFields = decidedByUserId
    ? `status = 'approved',
       decided_by = ?,
       decided_at = NOW(),`
    : "";
  const approvalValues = decidedByUserId ? [decidedByUserId] : [];

  await connection.execute(
    `UPDATE course_registration_requests
     SET ${approvalFields}
         enrollment_id = ?,
         tabulator_submitted_at = NULL,
         chairman_status = NULL,
         chairman_decided_by = NULL,
         chairman_decided_at = NULL,
         capped_total_marks = NULL,
         capped_letter_grade = NULL,
         capped_grade_point = NULL
     WHERE request_id = ?`,
    [...approvalValues, enrollmentId, request.request_id]
  );

  return enrollmentId;
};

// Fallback section: lazily repair older approved requests that were missing their prepared enrollment link.
// When tabulator opens older retake/improvement work, this service repairs missing enrollment links.
export const ensureRetakeImprovementEnrollment = async (connection, request) => {
  if (request.enrollment_id) return request;
  const enrollmentId = await prepareRetakeImprovementEnrollment(connection, request);
  return { ...request, enrollment_id: enrollmentId };
};

// Publish section: update the published result sheet and student academic summary for a verified attempt.
// When chairman approves retake/improvement, this service updates the published student result.
export const publishRetakeImprovementResult = async (
  connection,
  requestId,
  actorUserId,
  actorTeacherId = null
) => {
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

  if (!request) throw new Error("Request not found.");
  if (!["retake", "improvement"].includes(request.request_type)) {
    throw new Error("Only retake or improvement requests can be published here.");
  }
  if (request.status !== "approved") {
    throw new Error("Request must be coordinator-approved before publication.");
  }
  if (!request.tabulator_submitted_at) {
    throw new Error("Tabulator must submit marks before publication.");
  }
  const preparedRequest = await ensureRetakeImprovementEnrollment(connection, request);

  const [[fm]] = await connection.execute(
    `SELECT fm.*,
            cm.attendance_mark, cm.ct_mark, cm.mid_mark,
            cm.continuous_lab_performance_mark, cm.overall_assessment_mark
     FROM final_exam_marks fm
     LEFT JOIN component_marks cm ON cm.enrollment_id = fm.enrollment_id
     WHERE fm.enrollment_id = ?`,
    [preparedRequest.enrollment_id]
  );

  if (!fm || fm.first_examiner_mark === null || fm.second_examiner_mark === null) {
    throw new Error("Both examiner marks must be entered before publication.");
  }

  const check = checkThirdExaminerRequired(
    request.course_type,
    fm.first_examiner_mark,
    fm.second_examiner_mark
  );
  if (check.required && fm.third_examiner_mark === null) {
    throw new Error("Third examiner mark is required before this retake/improvement result can be published.");
  }

  const finalExamMark = calculateFinalExamMark(
    fm.first_examiner_mark,
    fm.second_examiner_mark,
    check.required ? fm.third_examiner_mark : null
  );
  const totalMarks = calculateTotalMark(fm.overall_assessment_mark || 0, finalExamMark);
  const cappedTotalMarks = request.request_type === "improvement" && totalMarks > IMPROVEMENT_MARK_CAP
    ? IMPROVEMENT_MARK_CAP
    : totalMarks;
  const gradeResult = await getGradeWithConnection(connection, cappedTotalMarks);
  const earnedCredit = gradeResult.letter_grade === "F" ? 0 : Number(request.credit);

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
     WHERE enrollment_id = ?`,
    [
      check.differenceValue,
      check.differencePercentage,
      check.required,
      finalExamMark,
      finalExamMark,
      totalMarks,
      actorTeacherId,
      preparedRequest.enrollment_id
    ]
  );

  await connection.execute(
    `UPDATE course_registration_requests
     SET capped_total_marks = ?,
         capped_letter_grade = ?,
         capped_grade_point = ?
     WHERE request_id = ?`,
    [cappedTotalMarks, gradeResult.letter_grade, gradeResult.grade_point, requestId]
  );

  const [[existingResultDetail]] = await connection.execute(
    `SELECT rd.result_details_id, rd.result_id, rs.result_batch_id,
            rb.batch_semester_id, bs.semester_number,
            rd.attendance_mark AS current_attendance_mark,
            rd.ct_mark AS current_ct_mark,
            rd.mid_mark AS current_mid_mark,
            rd.continuous_lab_performance_mark AS current_continuous_lab_performance_mark,
            rd.overall_assessment_mark AS current_overall_assessment_mark,
            rd.total_marks AS current_total_marks,
            rd.letter_grade AS current_letter_grade,
            rd.grade_point AS current_grade_point,
            rd.earned_credit AS current_earned_credit
     FROM result_details rd
     JOIN result_summary rs ON rs.result_id = rd.result_id
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
     JOIN course_offerings co ON co.offering_id = rd.offering_id
     WHERE co.course_id = (SELECT course_id FROM course_offerings WHERE offering_id = ?)
       AND rs.student_id = ?
       AND rb.status = 'published'
     ORDER BY rb.published_at DESC
     LIMIT 1`,
    [request.offering_id, request.student_id]
  );

  if (!existingResultDetail) {
    throw new Error("No published result found for this student/course to update.");
  }

  const previousTotalMarks = Number(existingResultDetail.current_total_marks || 0);
  const resultImproved = Number(cappedTotalMarks) > previousTotalMarks;
  const publishedTotalMarks = resultImproved ? cappedTotalMarks : previousTotalMarks;
  const publishedLetterGrade = resultImproved
    ? gradeResult.letter_grade
    : existingResultDetail.current_letter_grade;
  const publishedGradePoint = resultImproved
    ? Number(gradeResult.grade_point)
    : Number(existingResultDetail.current_grade_point);
  const publishedEarnedCredit = resultImproved
    ? earnedCredit
    : Number(existingResultDetail.current_earned_credit);
  const publishedRemarks = resultImproved
    ? request.request_type === "retake" ? "Retake" : `Improvement (cap: ${IMPROVEMENT_MARK_CAP})`
    : request.request_type === "retake"
      ? "Retake attempted; previous result retained"
      : "Improvement attempted; previous result retained";

  await connection.execute(
    `UPDATE course_registration_requests
     SET capped_total_marks = ?,
         capped_letter_grade = ?,
         capped_grade_point = ?
     WHERE request_id = ?`,
    [publishedTotalMarks, publishedLetterGrade, publishedGradePoint, requestId]
  );

  await connection.execute(
    `UPDATE result_details
     SET attendance_mark = ?,
         ct_mark = ?,
         mid_mark = ?,
         continuous_lab_performance_mark = ?,
         overall_assessment_mark = ?,
         total_marks = ?,
         letter_grade = ?,
         grade_point = ?,
         earned_credit = ?,
         attempt_type = ?,
         is_failed = ?,
         remarks = ?
     WHERE result_details_id = ?`,
    [
      resultImproved ? fm.attendance_mark : existingResultDetail.current_attendance_mark,
      resultImproved ? fm.ct_mark : existingResultDetail.current_ct_mark,
      resultImproved ? fm.mid_mark : existingResultDetail.current_mid_mark,
      resultImproved
        ? fm.continuous_lab_performance_mark
        : existingResultDetail.current_continuous_lab_performance_mark,
      resultImproved
        ? fm.overall_assessment_mark || 0
        : existingResultDetail.current_overall_assessment_mark,
      publishedTotalMarks,
      publishedLetterGrade,
      publishedGradePoint,
      publishedEarnedCredit,
      request.request_type,
      publishedLetterGrade === "F",
      publishedRemarks,
      existingResultDetail.result_details_id
    ]
  );

  const [allDetails] = await connection.execute(
    `SELECT rd.grade_point, rd.earned_credit, c.credit
     FROM result_details rd
     JOIN course_offerings co ON co.offering_id = rd.offering_id
     JOIN courses c ON c.course_id = co.course_id
     WHERE rd.result_id = ?`,
    [existingResultDetail.result_id]
  );

  const totalCredit = round2(allDetails.reduce((sum, row) => sum + Number(row.credit), 0));
  const newEarnedCredit = round2(allDetails.reduce((sum, row) => sum + Number(row.earned_credit), 0));
  const totalGradePoints = allDetails.reduce(
    (sum, row) => sum + Number(row.credit) * Number(row.grade_point),
    0
  );
  const newSgpa = totalCredit ? round2(totalGradePoints / totalCredit) : 0;

  await connection.execute(
    `UPDATE result_summary
     SET sgpa = ?, earned_credit = ?
     WHERE result_id = ?`,
    [newSgpa, newEarnedCredit, existingResultDetail.result_id]
  );

  await connection.execute(
    `UPDATE batch_semesters
     SET academic_status = 'semester_completed',
         result_published_at = COALESCE(result_published_at, NOW()),
         semester_completed_at = COALESCE(semester_completed_at, NOW())
     WHERE batch_semester_id = ?`,
    [existingResultDetail.batch_semester_id]
  );

  const [cgpaRows] = await connection.execute(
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
    [request.student_id, existingResultDetail.semester_number]
  );

  const cgpaTotalCredit = cgpaRows.reduce((sum, row) => sum + Number(row.credit), 0);
  const cgpaTotalPoints = cgpaRows.reduce(
    (sum, row) => sum + Number(row.credit) * Number(row.grade_point),
    0
  );
  const newCgpa = cgpaTotalCredit ? round2(cgpaTotalPoints / cgpaTotalCredit) : 0;

  const [semesterBatches] = await connection.execute(
    `SELECT rs.result_id
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
     WHERE rs.student_id = ?
       AND rb.status = 'published'
       AND bs.semester_number <= ?`,
    [request.student_id, existingResultDetail.semester_number]
  );
  for (const row of semesterBatches) {
    await connection.execute(
      `UPDATE result_summary SET cgpa = ? WHERE result_id = ?`,
      [newCgpa, row.result_id]
    );
  }

  const [[student]] = await connection.execute(
    `SELECT department_id FROM students WHERE student_id = ?`,
    [request.student_id]
  );
  if (student) {
    const [[creditRow]] = await connection.execute(
      `SELECT COALESCE(SUM(credit), 0) AS total_credit
       FROM courses
       WHERE department_id = ? AND semester_number BETWEEN 1 AND 8`,
      [student.department_id]
    );
    const [[gradSummary]] = await connection.execute(
      `SELECT COALESCE(SUM(rs.earned_credit), 0) AS completed_credit
       FROM result_summary rs
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       WHERE rs.student_id = ? AND rb.status = 'published'`,
      [request.student_id]
    );
    const [[latestCgpa]] = await connection.execute(
      `SELECT rs.cgpa
       FROM result_summary rs
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
       WHERE rs.student_id = ? AND rb.status = 'published'
       ORDER BY bs.semester_number DESC, rb.published_at DESC, rs.result_id DESC
       LIMIT 1`,
      [request.student_id]
    );
    const [[failedCount]] = await connection.execute(
      `SELECT COUNT(*) AS total
       FROM result_summary rs
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       JOIN result_details rd ON rd.result_id = rs.result_id
       WHERE rs.student_id = ? AND rb.status = 'published' AND rd.letter_grade = 'F'`,
      [request.student_id]
    );
    const [[publishedSemesters]] = await connection.execute(
      `SELECT COUNT(DISTINCT rb.batch_semester_id) AS total
       FROM result_summary rs
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       WHERE rs.student_id = ? AND rb.status = 'published'`,
      [request.student_id]
    );

    const failedCourses = Number(failedCount.total);
    const completedCredit = Number(gradSummary.completed_credit);
    const allSemestersPublished = Number(publishedSemesters.total) >= 8;
    const latestCgpaValue = Number(latestCgpa?.cgpa || 0);
    let gradStatus = "in_progress";
    if (failedCourses > 0) {
      gradStatus = "withheld";
    } else if (allSemestersPublished && completedCredit >= Number(creditRow.total_credit) && latestCgpaValue >= 2.5) {
      gradStatus = "eligible";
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
      [
        request.student_id,
        Number(creditRow.total_credit),
        completedCredit,
        latestCgpaValue,
        failedCourses,
        gradStatus
      ]
    );
  }

  await connection.execute(
    `UPDATE course_registration_requests
     SET chairman_status = 'published',
         chairman_decided_by = ?,
         chairman_decided_at = NOW()
     WHERE request_id = ?`,
    [actorUserId, requestId]
  );

  return {
    request_type: request.request_type,
    result_updated: resultImproved,
    previous_total_marks: previousTotalMarks,
    attempted_total_marks: totalMarks,
    effective_attempt_total_marks: cappedTotalMarks,
    total_marks: publishedTotalMarks,
    letter_grade: publishedLetterGrade,
    grade_point: publishedGradePoint,
    earned_credit: publishedEarnedCredit
  };
};
