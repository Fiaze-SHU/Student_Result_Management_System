import pool from "../config/db.js";

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data,
  });
};

const getStudentProfile = async (userId) => {
  const [rows] = await pool.execute(
    `SELECT s.*, u.name, u.email, b.batch_name, b.session,
            d.department_name, d.department_code
     FROM students s
     JOIN users u ON u.user_id = s.user_id
     JOIN batches b ON b.batch_id = s.batch_id
     JOIN departments d ON d.department_id = b.department_id
     WHERE s.user_id = ?
     LIMIT 1`,
    [userId],
  );
  return rows[0] || null;
};

const toId = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

const cleanText = (value) => String(value ?? "").trim();

const loadGraduationStatus = async (student) => {
  const [[savedStatus]] = await pool.execute(
    `SELECT * FROM student_graduation_status WHERE student_id = ?`,
    [student.student_id],
  );

  const [[creditRow]] = await pool.execute(
    `SELECT COALESCE(SUM(credit), 0) AS total_required_credit
     FROM courses
     WHERE department_id = ? AND semester_number BETWEEN 1 AND 8`,
    [student.department_id],
  );

  const [[creditSummary]] = await pool.execute(
    `SELECT COALESCE(SUM(rs.earned_credit), 0) AS completed_credit
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     WHERE rs.student_id = ? AND rb.status = 'published'`,
    [student.student_id],
  );

  const [[latestCgpa]] = await pool.execute(
    `SELECT rs.cgpa
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
     WHERE rs.student_id = ? AND rb.status = 'published'
     ORDER BY bs.semester_number DESC, rb.published_at DESC, rs.result_id DESC
     LIMIT 1`,
    [student.student_id],
  );

  const [[failed]] = await pool.execute(
    `SELECT COUNT(*) AS total
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     JOIN result_details rd ON rd.result_id = rs.result_id
     WHERE rs.student_id = ? AND rb.status = 'published' AND rd.letter_grade = 'F'`,
    [student.student_id],
  );

  const [[published]] = await pool.execute(
    `SELECT COUNT(DISTINCT rb.batch_semester_id) AS total
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     WHERE rs.student_id = ? AND rb.status = 'published'`,
    [student.student_id],
  );

  const publishedSemesters = Number(published.total || 0);
  const totalRequiredCredit = Number(savedStatus?.total_required_credit ?? creditRow.total_required_credit ?? 0);
  const completedCredit = Number(savedStatus?.completed_credit ?? creditSummary.completed_credit ?? 0);
  const cgpa = Number(savedStatus?.cgpa ?? latestCgpa?.cgpa ?? 0);
  const failedCourses = Number(savedStatus?.failed_courses ?? failed.total ?? 0);
  let status = savedStatus?.status || "in_progress";

  if (status !== "graduated") {
    status = publishedSemesters >= 8
      && completedCredit >= totalRequiredCredit
      && cgpa >= 2.5
      && failedCourses === 0
        ? "eligible"
        : publishedSemesters >= 8
          ? "withheld"
          : "in_progress";
  }

  return {
    ...(savedStatus || {}),
    total_required_credit: totalRequiredCredit,
    completed_credit: completedCredit,
    cgpa,
    failed_courses: failedCourses,
    published_semesters: publishedSemesters,
    required_cgpa: 2.5,
    status,
  };
};

const loadSemesterResultData = async (
  student,
  batchSemesterId,
  publishedOnly = false,
) => {
  const [[semester]] = await pool.execute(
    `SELECT bs.*, b.batch_name, b.session
     FROM batch_semesters bs
     JOIN batches b ON b.batch_id = bs.batch_id
     WHERE bs.batch_semester_id = ? AND bs.batch_id = ?`,
    [batchSemesterId, student.batch_id],
  );
  if (!semester) return null;

  const [[summary]] = await pool.execute(
    `SELECT rs.*
     FROM result_summary rs
     JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
     WHERE rb.batch_semester_id = ?
       AND rb.status = 'published'
       AND rs.student_id = ?
     LIMIT 1`,
    [batchSemesterId, student.student_id],
  );

  if (publishedOnly && !summary) {
    return { semester, summary: null, courses: [] };
  }

  const [courses] = await pool.execute(
    `SELECT co.offering_id, c.course_code, c.course_title, c.course_type, c.credit,
            cm.attendance_mark,
            CASE WHEN c.course_type = 'theory' THEN cm.ct_mark ELSE NULL END AS ct_mark,
            CASE WHEN c.course_type = 'theory' THEN cm.mid_mark ELSE NULL END AS mid_mark,
            CASE WHEN c.course_type = 'lab' THEN cm.continuous_lab_performance_mark ELSE NULL END AS continuous_lab_performance_mark,
            CASE WHEN cm.is_submitted = TRUE THEN cm.overall_assessment_mark ELSE NULL END AS overall_assessment_mark,
            CASE WHEN rb.status = 'published' THEN rd.letter_grade ELSE NULL END AS letter_grade,
            CASE WHEN rb.status = 'published' THEN rd.grade_point ELSE NULL END AS grade_point,
            CASE WHEN rb.status = 'published' THEN rd.earned_credit ELSE NULL END AS earned_credit,
            CASE WHEN rb.status = 'published' THEN rd.attempt_type ELSE NULL END AS attempt_type,
            CASE WHEN rb.status = 'published' THEN rd.remarks ELSE NULL END AS remarks
       FROM course_offerings co
       JOIN courses c ON c.course_id = co.course_id
     JOIN enrollments e ON e.offering_id = co.offering_id AND e.student_id = ? AND e.registration_status <> 'dropped'
     LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id AND cm.is_submitted = TRUE
     LEFT JOIN result_batch rb ON rb.batch_semester_id = co.batch_semester_id AND rb.status = 'published'
     LEFT JOIN result_summary rs ON rs.result_batch_id = rb.result_batch_id AND rs.student_id = e.student_id
     LEFT JOIN result_details rd ON rd.result_id = rs.result_id AND rd.offering_id = co.offering_id
     WHERE co.batch_semester_id = ?
     ORDER BY c.course_code`,
    [student.student_id, batchSemesterId],
  );

  return { semester, summary: summary || null, courses };
};

// When student opens the profile area, this backend loads personal and enrollment information.
export const studentProfile = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");

    const [[enrollmentSummary]] = await pool.execute(
      `SELECT COUNT(*) AS enrolled_courses
       FROM enrollments e
       WHERE e.student_id = ? AND e.registration_status <> 'dropped'`,
      [student.student_id],
    );

    return send(res, 200, true, "Student profile loaded.", {
      student,
      enrollmentSummary,
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student opens the dashboard, this backend loads semester summary, CGPA, credits, and graduation status.
export const studentDashboard = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");

    const [[currentSemester]] = await pool.execute(
      `SELECT bs.*,
              CASE WHEN rb.status = 'published' THEN 'Published' ELSE bs.academic_status END AS display_academic_status,
              rb.status AS result_status
       FROM batch_semesters bs
       LEFT JOIN result_batch rb
         ON rb.batch_semester_id = bs.batch_semester_id
        AND rb.status = 'published'
       WHERE bs.batch_id = ?
       ORDER BY bs.batch_semester_id DESC
       LIMIT 1`,
      [student.batch_id],
    );

    const [[summary]] = await pool.execute(
      `SELECT rs.sgpa, rs.cgpa, rs.earned_credit, rs.total_credit, rb.status AS result_status
       FROM result_summary rs
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       WHERE rs.student_id = ? AND rb.status = 'published'
       ORDER BY rb.published_at DESC, rs.result_id DESC
       LIMIT 1`,
      [student.student_id],
    );

    const [[creditSummary]] = await pool.execute(
      `SELECT COALESCE(SUM(rs.earned_credit), 0) AS earned_credit
       FROM result_summary rs
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       WHERE rs.student_id = ?
         AND rb.status = 'published'`,
      [student.student_id],
    );

    const graduation = await loadGraduationStatus(student);

    return send(res, 200, true, "Student dashboard loaded.", {
      student,
      currentSemester,
      summary: summary ? {
        ...summary,
        earned_credit: creditSummary.earned_credit,
      } : {
        sgpa: null,
        cgpa: null,
        earned_credit: creditSummary.earned_credit,
        total_credit: null,
        result_status: null,
      },
      graduation,
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student opens the semester selector, this backend loads all semesters and published GPA summaries.
export const studentSemesters = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");

    const [rows] = await pool.execute(
      `SELECT bs.batch_semester_id, bs.semester, bs.academic_status,
              CASE WHEN rb.status = 'published' THEN 'Published' ELSE bs.academic_status END AS display_academic_status,
              rb.status AS result_status, rb.result_batch_id,
              CASE WHEN rb.status = 'published' THEN rs.sgpa ELSE NULL END AS sgpa,
              CASE WHEN rb.status = 'published' THEN rs.cgpa ELSE NULL END AS cgpa,
              CASE WHEN rb.status = 'published' THEN rs.earned_credit ELSE NULL END AS earned_credit,
              CASE WHEN rb.status = 'published' THEN rs.total_credit ELSE NULL END AS total_credit
       FROM batch_semesters bs
       LEFT JOIN result_batch rb
         ON rb.batch_semester_id = bs.batch_semester_id
        AND rb.status = 'published'
       LEFT JOIN result_summary rs
         ON rs.result_batch_id = rb.result_batch_id AND rs.student_id = ?
       WHERE bs.batch_id = ?
       ORDER BY bs.batch_semester_id`,
      [student.student_id, student.batch_id],
    );
    return send(res, 200, true, "Semesters loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student selects a semester, this backend loads component marks and published result details.
export const studentSemesterResults = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");

    const { batchSemesterId } = req.params;
    const data = await loadSemesterResultData(student, batchSemesterId);
    if (!data)
      return send(res, 404, false, "Semester not found for this student.");

    return send(res, 200, true, "Semester result loaded.", data);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student views enrolled subjects, this backend loads course and submitted component mark details.
export const studentSubjects = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");
    const params = [student.student_id];
    let semesterFilter = "";
    if (req.query.batch_semester_id) {
      semesterFilter = "AND co.batch_semester_id = ?";
      params.push(req.query.batch_semester_id);
    }

    const [rows] = await pool.execute(
      `SELECT e.enrollment_id, co.offering_id, co.batch_semester_id, co.status AS offering_status,
              bs.semester, bs.academic_status,
              c.course_code, c.course_title, c.course_type, c.credit,
              u.name AS course_teacher_name,
              cm.attendance_mark,
              CASE WHEN c.course_type = 'theory' THEN cm.ct_mark ELSE NULL END AS ct_mark,
              CASE WHEN c.course_type = 'theory' THEN cm.mid_mark ELSE NULL END AS mid_mark,
              CASE WHEN c.course_type = 'lab' THEN cm.continuous_lab_performance_mark ELSE NULL END AS continuous_lab_performance_mark,
              CASE WHEN cm.is_submitted = TRUE THEN cm.overall_assessment_mark ELSE NULL END AS overall_assessment_mark
       FROM enrollments e
       JOIN course_offerings co ON co.offering_id = e.offering_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN teachers t ON t.teacher_id = co.course_teacher_id
       JOIN users u ON u.user_id = t.user_id
       LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id AND cm.is_submitted = TRUE
       WHERE e.student_id = ? AND e.registration_status <> 'dropped' ${semesterFilter}
       ORDER BY bs.batch_semester_id, c.course_code`,
      params,
    );

    return send(res, 200, true, "Student subjects loaded.", rows);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student clicks Print, this backend loads the published result sheet for printing.
export const studentPrintableResult = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");
    const data = await loadSemesterResultData(
      student,
      req.params.batchSemesterId,
      true,
    );
    if (!data)
      return send(res, 404, false, "Semester not found for this student.");
    if (!data.summary)
      return send(
        res,
        404,
        false,
        "Published result is not available for this semester.",
      );

    return send(res, 200, true, "Printable result loaded.", {
      student,
      ...data,
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student checks notices, this backend returns the current notice response.
export const studentNotices = async (req, res) => {
  return send(
    res,
    200,
    true,
    "No notices module is defined in the current schema.",
    [],
  );
};

// When student opens retake/improvement options, this backend checks course eligibility.
export const studentRegistrationOptions = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");

    const [rows] = await pool.execute(
      `SELECT co.offering_id, co.batch_semester_id, co.status AS offering_status,
              bs.semester, bs.academic_status,
              c.course_code, c.course_title, c.course_type, c.credit,
              u.name AS course_teacher_name,
              e.enrollment_id,
              e.registration_status,
              e.registration_type,
              pr.total_marks AS published_total_marks,
              pr.letter_grade AS published_letter_grade,
              pr.grade_point AS published_grade_point,
              pr.attempt_type AS published_attempt_type,
              pr.remarks AS published_remarks,
              COALESCE(attempt_crr.retake_attempt_count, 0) AS retake_attempt_count,
              COALESCE(attempt_crr.improvement_attempt_count, 0) AS improvement_attempt_count,
              active_crr.request_id AS active_request_id,
              active_crr.request_type AS active_request_type,
              active_crr.status AS active_request_status,
              active_crr.chairman_status AS active_chairman_status
       FROM course_offerings co
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN courses c ON c.course_id = co.course_id
       JOIN teachers t ON t.teacher_id = co.course_teacher_id
       JOIN users u ON u.user_id = t.user_id
       LEFT JOIN (
         SELECT result_co.course_id, rd.total_marks, rd.letter_grade, rd.grade_point,
                rd.attempt_type, rd.remarks
         FROM result_details rd
         JOIN course_offerings result_co ON result_co.offering_id = rd.offering_id
         JOIN result_summary rs ON rs.result_id = rd.result_id
         JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
         WHERE rs.student_id = ? AND rb.status = 'published'
       ) pr ON pr.course_id = co.course_id
       LEFT JOIN (
         SELECT attempt_co.course_id,
                SUM(CASE WHEN crr.request_type = 'retake' THEN 1 ELSE 0 END) AS retake_attempt_count,
                SUM(CASE WHEN crr.request_type = 'improvement' THEN 1 ELSE 0 END) AS improvement_attempt_count
         FROM course_registration_requests crr
         JOIN course_offerings attempt_co ON attempt_co.offering_id = crr.offering_id
         WHERE crr.student_id = ?
           AND crr.request_type IN ('retake', 'improvement')
           AND crr.status <> 'rejected'
           AND (crr.chairman_status IS NULL OR crr.chairman_status <> 'chairman_rejected')
         GROUP BY attempt_co.course_id
       ) attempt_crr ON attempt_crr.course_id = co.course_id
       LEFT JOIN enrollments e
         ON e.offering_id = co.offering_id
        AND e.student_id = ?
        AND e.registration_status <> 'dropped'
       LEFT JOIN course_registration_requests active_crr
         ON active_crr.student_id = ?
        AND active_crr.request_type IN ('retake', 'improvement')
        AND EXISTS (
          SELECT 1
          FROM course_offerings active_co
          WHERE active_co.offering_id = active_crr.offering_id
            AND active_co.course_id = co.course_id
        )
        AND (
          active_crr.status = 'pending'
          OR (
            active_crr.status = 'approved'
            AND (active_crr.chairman_status IS NULL OR active_crr.chairman_status = 'pending_chairman')
          )
        )
       WHERE bs.batch_id = ?
       ORDER BY bs.semester_number, c.course_code`,
      [student.student_id, student.student_id, student.student_id, student.student_id, student.batch_id],
    );

    const options = rows.map((row) => {
      const hasPublishedResult = row.published_total_marks !== null && row.published_total_marks !== undefined;
      const totalMarks = Number(row.published_total_marks || 0);
      const gradePoint = Number(row.published_grade_point || 0);
      const isTheoryCourse = row.course_type === "theory";
      const isLabCourse = row.course_type === "lab";
      const isFailed = hasPublishedResult && (row.published_letter_grade === "F" || totalMarks < 40);
      const hasActiveRequest = Boolean(row.active_request_id);
      const retakeAttemptCount = Number(row.retake_attempt_count || 0);
      const improvementAttemptCount = Number(row.improvement_attempt_count || 0);
      const hasImprovementAttemptsRemaining = improvementAttemptCount < 2;
      const retakeEligible = hasPublishedResult && isFailed && !hasActiveRequest;
      const improvementEligible = hasPublishedResult
        && !isFailed
        && isTheoryCourse
        && (totalMarks < 65 || gradePoint < 3.25)
        && !hasActiveRequest
        && hasImprovementAttemptsRemaining;

      let eligibility_note = "Published result required for retake or improvement.";
      if (hasActiveRequest) {
        eligibility_note = `Active ${row.active_request_type} request is already ${row.active_request_status}.`;
      } else if (retakeEligible) {
        eligibility_note = "Eligible for retake because the course is still failed.";
      } else if (isLabCourse && hasPublishedResult) {
        eligibility_note = "Lab courses are only eligible for retake when failed.";
      } else if (!hasImprovementAttemptsRemaining && !isFailed) {
        eligibility_note = "Maximum 2 improvement attempts already used for this course.";
      } else if (improvementEligible) {
        eligibility_note = "Eligible for improvement because the result is below B+ / 65 marks.";
      } else if (hasPublishedResult) {
        eligibility_note = "Not eligible for retake or improvement.";
      }

      const studentVisibleRow = { ...row };
      delete studentVisibleRow.published_total_marks;

      return {
        ...studentVisibleRow,
        is_failed: isFailed,
        retake_attempt_count: retakeAttemptCount,
        improvement_attempt_count: improvementAttemptCount,
        improvement_attempt_limit: 2,
        improvement_attempts_remaining: Math.max(0, 2 - improvementAttemptCount),
        retake_eligible: retakeEligible,
        improvement_eligible: improvementEligible,
        eligibility_note
      };
    });

    return send(res, 200, true, "Course registration options loaded.", options);
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};

// When student submits retake or improvement request, this backend validates and stores the request.
export const requestCourseRegistration = async (req, res) => {
  try {
    const student = await getStudentProfile(req.session.user.user_id);
    if (!student) return send(res, 404, false, "Student profile not found.");

    const offeringId = toId(req.body.offering_id);
    const requestType = cleanText(req.body.request_type).toLowerCase();
    const reason = cleanText(req.body.reason);
    if (!offeringId || !["retake", "improvement"].includes(requestType)) {
      return send(res, 400, false, "Valid offering and request type (retake or improvement) are required.");
    }

    const [[offering]] = await pool.execute(
      `SELECT co.offering_id, co.batch_semester_id, co.course_id,
              c.course_type, bs.batch_id, b.department_id
       FROM course_offerings co
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN courses c ON c.course_id = co.course_id
       WHERE co.offering_id = ?`,
      [offeringId],
    );
    if (!offering) return send(res, 404, false, "Course offering not found.");

    // Improvement only for theory courses
    if (requestType === "improvement" && offering.course_type !== "theory") {
      return send(res, 400, false, "Improvement requests are only allowed for theory courses.");
    }

    // Must have a published result for this course
    const [[publishedResult]] = await pool.execute(
      `SELECT rd.total_marks, rd.letter_grade, rd.grade_point
       FROM result_details rd
       JOIN result_summary rs ON rs.result_id = rd.result_id
       JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
       JOIN course_offerings result_co ON result_co.offering_id = rd.offering_id
       WHERE result_co.course_id = ?
         AND rs.student_id = ?
         AND rb.status = 'published'
       ORDER BY rb.published_at DESC
       LIMIT 1`,
      [offering.course_id, student.student_id],
    );

    if (!publishedResult) {
      return send(res, 400, false, "No published result found for this course. Retake/Improvement is only allowed after a result has been published.");
    }

    const totalMarks = Number(publishedResult.total_marks);
    const letterGrade = publishedResult.letter_grade;
    const isFailedResult = letterGrade === "F" || totalMarks < 40;

    // Retake eligibility: F grade OR total < 40
    if (requestType === "retake") {
      if (!isFailedResult) {
        return send(res, 400, false, `Retake is only allowed for failed courses. Your published grade: ${letterGrade || "-"}.`);
      }
    }

    // Improvement eligibility: total < 65 OR grade below B+
    if (requestType === "improvement") {
      if (isFailedResult) {
        return send(res, 400, false, "Failed courses must use retake, not improvement.");
      }
      const gradePoints = { "A+": 4.00, "A": 3.75, "A-": 3.50, "B+": 3.25 };
      const isBelowBPlus = !(letterGrade in gradePoints) || Number(publishedResult.grade_point) < 3.25;
      if (totalMarks >= 65 && !isBelowBPlus) {
        return send(res, 400, false, `Improvement is only allowed if total marks < 65 or grade is below B+. Your published grade: ${letterGrade || "-"}.`);
      }
    }

    const [[duplicate]] = await pool.execute(
      `SELECT crr.request_id
       FROM course_registration_requests crr
       JOIN course_offerings request_co ON request_co.offering_id = crr.offering_id
       WHERE crr.student_id = ?
         AND request_co.course_id = ?
         AND crr.request_type IN ('retake', 'improvement')
         AND (
           crr.status = 'pending'
           OR (
             crr.status = 'approved'
             AND (crr.chairman_status IS NULL OR crr.chairman_status = 'pending_chairman')
           )
         )
       LIMIT 1`,
      [student.student_id, offering.course_id],
    );
    if (duplicate) {
      return send(res, 409, false, "An active retake/improvement request already exists for this course.");
    }

    if (requestType === "improvement") {
      const [[attempts]] = await pool.execute(
        `SELECT COUNT(*) AS total
         FROM course_registration_requests crr
         JOIN course_offerings request_co ON request_co.offering_id = crr.offering_id
         WHERE crr.student_id = ?
           AND request_co.course_id = ?
           AND crr.request_type = 'improvement'
           AND crr.status <> 'rejected'
           AND (crr.chairman_status IS NULL OR crr.chairman_status <> 'chairman_rejected')`,
        [student.student_id, offering.course_id],
      );
      if (Number(attempts.total) >= 2) {
        return send(res, 400, false, "Maximum 2 improvement attempts are allowed for this course.");
      }
    }

    const [result] = await pool.execute(
      `INSERT INTO course_registration_requests (student_id, offering_id, request_type, reason)
       VALUES (?, ?, ?, ?)`,
      [student.student_id, offeringId, requestType, reason || null],
    );

    return send(res, 201, true, "Request submitted successfully. The Exam Coordinator will review your request.", {
      request_id: result.insertId,
    });
  } catch (error) {
    return send(res, 500, false, error.message);
  }
};
