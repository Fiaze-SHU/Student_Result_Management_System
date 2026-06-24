-- database-only enhancements. (safe to run after database/schema.sql)

USE student_result_management_system;


-- Views: read-only reporting helpers


CREATE OR REPLACE VIEW vw_student_result_card AS
SELECT
  rs.result_id,
  rd.result_details_id,
  s.student_id,
  u.name AS student_name,
  s.registration_no,
  s.exam_roll,
  d.department_code,
  d.department_name,
  b.batch_id,
  b.batch_name,
  b.session,
  bs.batch_semester_id,
  bs.semester,
  bs.semester_number,
  rb.result_batch_id,
  rb.status AS result_status,
  rb.published_at,
  c.course_id,
  c.course_code,
  c.course_title,
  c.course_type,
  c.credit,
  rd.attendance_mark,
  rd.ct_mark,
  rd.mid_mark,
  rd.continuous_lab_performance_mark,
  rd.overall_assessment_mark,
  rd.total_marks,
  rd.letter_grade,
  rd.grade_point,
  rd.earned_credit,
  rd.attempt_type,
  rd.is_failed,
  rd.remarks,
  rs.total_credit,
  rs.sgpa,
  rs.cgpa
FROM result_summary rs
JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
JOIN batch_semesters bs ON bs.batch_semester_id = rb.batch_semester_id
JOIN batches b ON b.batch_id = bs.batch_id
JOIN departments d ON d.department_id = b.department_id
JOIN students s ON s.student_id = rs.student_id
JOIN users u ON u.user_id = s.user_id
JOIN result_details rd ON rd.result_id = rs.result_id
JOIN course_offerings co ON co.offering_id = rd.offering_id
JOIN courses c ON c.course_id = co.course_id;

CREATE OR REPLACE VIEW vw_tabulation_sheet AS
SELECT
  e.enrollment_id,
  e.student_id,
  u.name AS student_name,
  s.registration_no,
  s.exam_roll,
  e.registration_status,
  e.registration_type,
  co.offering_id,
  bs.batch_semester_id,
  bs.semester,
  b.batch_id,
  b.batch_name,
  b.session,
  d.department_code,
  c.course_id,
  c.course_code,
  c.course_title,
  c.course_type,
  c.credit,
  cm.attendance_mark,
  cm.ct_mark,
  cm.mid_mark,
  cm.continuous_lab_performance_mark,
  cm.overall_assessment_mark,
  cm.is_submitted AS component_submitted,
  cm.is_locked AS component_locked,
  fm.first_examiner_mark,
  fm.second_examiner_mark,
  fm.third_examiner_mark,
  fm.final_exam_mark,
  fm.grand_total,
  fm.is_third_examiner_required,
  fm.is_finalized
FROM enrollments e
JOIN students s ON s.student_id = e.student_id
JOIN users u ON u.user_id = s.user_id
JOIN course_offerings co ON co.offering_id = e.offering_id
JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
JOIN batches b ON b.batch_id = bs.batch_id
JOIN departments d ON d.department_id = b.department_id
JOIN courses c ON c.course_id = co.course_id
LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id;

CREATE OR REPLACE VIEW vw_mark_submission_status AS
SELECT
  co.offering_id,
  co.batch_semester_id,
  bs.semester,
  b.batch_id,
  b.batch_name,
  b.session,
  d.department_code,
  c.course_id,
  c.course_code,
  c.course_title,
  c.course_type,
  co.status AS offering_status,
  co.is_class_completed,
  teacher_user.name AS course_teacher_name,
  msd.deadline_at,
  COUNT(e.enrollment_id) AS enrolled_students,
  SUM(CASE WHEN cm.is_submitted = TRUE THEN 1 ELSE 0 END) AS submitted_components,
  SUM(CASE WHEN fm.first_examiner_submitted = TRUE THEN 1 ELSE 0 END) AS submitted_first_examiner_marks,
  SUM(CASE WHEN fm.first_examiner_mark IS NOT NULL AND fm.second_examiner_mark IS NOT NULL THEN 1 ELSE 0 END) AS completed_final_mark_pairs
FROM course_offerings co
JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
JOIN batches b ON b.batch_id = bs.batch_id
JOIN departments d ON d.department_id = b.department_id
JOIN courses c ON c.course_id = co.course_id
JOIN teachers t ON t.teacher_id = co.course_teacher_id
JOIN users teacher_user ON teacher_user.user_id = t.user_id
LEFT JOIN mark_submission_deadlines msd ON msd.offering_id = co.offering_id
LEFT JOIN enrollments e
  ON e.offering_id = co.offering_id
 AND e.registration_status <> 'dropped'
LEFT JOIN component_marks cm ON cm.enrollment_id = e.enrollment_id
LEFT JOIN final_exam_marks fm ON fm.enrollment_id = e.enrollment_id
GROUP BY
  co.offering_id,
  co.batch_semester_id,
  bs.semester,
  b.batch_id,
  b.batch_name,
  b.session,
  d.department_code,
  c.course_id,
  c.course_code,
  c.course_title,
  c.course_type,
  co.status,
  co.is_class_completed,
  teacher_user.name,
  msd.deadline_at;


-- Triggers: DB-level guard for direct database writes


DROP TRIGGER IF EXISTS trg_component_marks_validate_before_insert;
DROP TRIGGER IF EXISTS trg_component_marks_validate_before_update;

DELIMITER $$

CREATE TRIGGER trg_component_marks_validate_before_insert
BEFORE INSERT ON component_marks
FOR EACH ROW
BEGIN
  IF NEW.attendance_mark IS NOT NULL AND (NEW.attendance_mark < 0 OR NEW.attendance_mark > 10) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Attendance mark must be between 0 and 10.';
  END IF;

  IF NEW.ct_mark IS NOT NULL AND (NEW.ct_mark < 0 OR NEW.ct_mark > 10) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CT mark must be between 0 and 10.';
  END IF;

  IF NEW.mid_mark IS NOT NULL AND (NEW.mid_mark < 0 OR NEW.mid_mark > 20) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Mid mark must be between 0 and 20.';
  END IF;

  IF NEW.continuous_lab_performance_mark IS NOT NULL
     AND (NEW.continuous_lab_performance_mark < 0 OR NEW.continuous_lab_performance_mark > 45) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Continuous lab performance mark must be between 0 and 45.';
  END IF;

  IF NEW.overall_assessment_mark IS NOT NULL
     AND (NEW.overall_assessment_mark < 0 OR NEW.overall_assessment_mark > 55) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Overall assessment mark must be between 0 and 55.';
  END IF;
END$$

CREATE TRIGGER trg_component_marks_validate_before_update
BEFORE UPDATE ON component_marks
FOR EACH ROW
BEGIN
  IF NEW.attendance_mark IS NOT NULL AND (NEW.attendance_mark < 0 OR NEW.attendance_mark > 10) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Attendance mark must be between 0 and 10.';
  END IF;

  IF NEW.ct_mark IS NOT NULL AND (NEW.ct_mark < 0 OR NEW.ct_mark > 10) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CT mark must be between 0 and 10.';
  END IF;

  IF NEW.mid_mark IS NOT NULL AND (NEW.mid_mark < 0 OR NEW.mid_mark > 20) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Mid mark must be between 0 and 20.';
  END IF;

  IF NEW.continuous_lab_performance_mark IS NOT NULL
     AND (NEW.continuous_lab_performance_mark < 0 OR NEW.continuous_lab_performance_mark > 45) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Continuous lab performance mark must be between 0 and 45.';
  END IF;

  IF NEW.overall_assessment_mark IS NOT NULL
     AND (NEW.overall_assessment_mark < 0 OR NEW.overall_assessment_mark > 55) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Overall assessment mark must be between 0 and 55.';
  END IF;
END$$


-- Procedure with WITH


DROP PROCEDURE IF EXISTS sp_get_student_semester_summary$$

CREATE PROCEDURE sp_get_student_semester_summary(
  IN p_student_id INT,
  IN p_batch_semester_id INT
)
BEGIN
  WITH enrolled_courses AS (
    SELECT e.enrollment_id, co.offering_id
    FROM enrollments e
    JOIN course_offerings co ON co.offering_id = e.offering_id
    WHERE e.student_id = p_student_id
      AND co.batch_semester_id = p_batch_semester_id
      AND e.registration_status <> 'dropped'
  ),
  semester_counts AS (
    SELECT
      COUNT(*) AS total_enrolled_courses,
      SUM(CASE WHEN cm.is_submitted = TRUE THEN 1 ELSE 0 END) AS submitted_components,
      SUM(CASE WHEN fm.first_examiner_mark IS NOT NULL AND fm.second_examiner_mark IS NOT NULL THEN 1 ELSE 0 END) AS submitted_finals
    FROM enrolled_courses ec
    LEFT JOIN component_marks cm ON cm.enrollment_id = ec.enrollment_id
    LEFT JOIN final_exam_marks fm ON fm.enrollment_id = ec.enrollment_id
  ),
  published_summary AS (
    SELECT rs.result_id, rs.total_credit, rs.earned_credit, rs.sgpa, rs.cgpa,
           rb.result_batch_id, rb.status AS result_status, rb.published_at
    FROM result_summary rs
    JOIN result_batch rb ON rb.result_batch_id = rs.result_batch_id
    WHERE rs.student_id = p_student_id
      AND rb.batch_semester_id = p_batch_semester_id
      AND rb.status = 'published'
    LIMIT 1
  ),
  grade_counts AS (
    SELECT rd.letter_grade, COUNT(*) AS grade_total
    FROM published_summary ps
    JOIN result_details rd ON rd.result_id = ps.result_id
    GROUP BY rd.letter_grade
  ),
  grade_summary AS (
    SELECT GROUP_CONCAT(CONCAT(letter_grade, ':', grade_total) ORDER BY letter_grade SEPARATOR ', ') AS grade_breakdown
    FROM grade_counts
  )
  SELECT
    p_student_id AS student_id,
    p_batch_semester_id AS batch_semester_id,
    sc.total_enrolled_courses,
    COALESCE(sc.submitted_components, 0) AS submitted_components,
    COALESCE(sc.submitted_finals, 0) AS submitted_finals,
    ps.result_batch_id,
    ps.result_status,
    ps.published_at,
    ps.total_credit,
    ps.earned_credit,
    ps.sgpa,
    ps.cgpa,
    gs.grade_breakdown
  FROM semester_counts sc
  LEFT JOIN published_summary ps ON TRUE
  LEFT JOIN grade_summary gs ON TRUE;
END$$

DELIMITER ;


-- Indexes


DROP PROCEDURE IF EXISTS sp_add_index_if_missing;

DELIMITER $$

CREATE PROCEDURE sp_add_index_if_missing(
  IN p_table_name VARCHAR(64),
  IN p_index_name VARCHAR(64),
  IN p_alter_sql TEXT
)
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.statistics
    WHERE table_schema = DATABASE()
      AND table_name = p_table_name
      AND index_name = p_index_name
  ) THEN
    SET @ddl = p_alter_sql;
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END$$

DELIMITER ;

CALL sp_add_index_if_missing(
  'audit_log',
  'idx_audit_log_user_time',
  'ALTER TABLE audit_log ADD INDEX idx_audit_log_user_time (user_id, action_time)'
);

CALL sp_add_index_if_missing(
  'audit_log',
  'idx_audit_log_action_time',
  'ALTER TABLE audit_log ADD INDEX idx_audit_log_action_time (action_time)'
);

CALL sp_add_index_if_missing(
  'unlock_requests',
  'idx_unlock_requests_status_reference',
  'ALTER TABLE unlock_requests ADD INDEX idx_unlock_requests_status_reference (status, reference_type, reference_id)'
);

CALL sp_add_index_if_missing(
  'course_registration_requests',
  'idx_crr_student_status_type',
  'ALTER TABLE course_registration_requests ADD INDEX idx_crr_student_status_type (student_id, status, request_type)'
);

CALL sp_add_index_if_missing(
  'course_registration_requests',
  'idx_crr_offering_status',
  'ALTER TABLE course_registration_requests ADD INDEX idx_crr_offering_status (offering_id, status)'
);

CALL sp_add_index_if_missing(
  'result_batch',
  'idx_result_batch_status_semester',
  'ALTER TABLE result_batch ADD INDEX idx_result_batch_status_semester (status, batch_semester_id)'
);

DROP PROCEDURE IF EXISTS sp_add_index_if_missing;
