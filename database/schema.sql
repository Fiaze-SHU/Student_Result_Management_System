
-- Student Result Management System — Production Grade Schema


CREATE DATABASE IF NOT EXISTS student_result_management_system;
USE student_result_management_system;

SET FOREIGN_KEY_CHECKS = 0;

DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS student_graduation_status;
DROP TABLE IF EXISTS result_details;
DROP TABLE IF EXISTS result_summary;
DROP TABLE IF EXISTS result_batch;
DROP TABLE IF EXISTS unlock_requests;
DROP TABLE IF EXISTS recheck_requests;
DROP TABLE IF EXISTS tabulation_status;
DROP TABLE IF EXISTS third_examiner_request_students;
DROP TABLE IF EXISTS third_examiner_requests;
DROP TABLE IF EXISTS mark_submission_deadlines;
DROP TABLE IF EXISTS final_exam_marks;
DROP TABLE IF EXISTS component_marks;
DROP TABLE IF EXISTS course_registration_requests;
DROP TABLE IF EXISTS enrollments;
DROP TABLE IF EXISTS course_offerings;
DROP TABLE IF EXISTS tabulators;
DROP TABLE IF EXISTS exam_coordinator_assignments;
DROP TABLE IF EXISTS chairman_assignments;
DROP TABLE IF EXISTS courses;
DROP TABLE IF EXISTS teachers;
DROP TABLE IF EXISTS students;
DROP TABLE IF EXISTS batch_semesters;
DROP TABLE IF EXISTS batches;
DROP TABLE IF EXISTS departments;
DROP TABLE IF EXISTS grading_system;
DROP TABLE IF EXISTS users;

SET FOREIGN_KEY_CHECKS = 1;


-- Core User Infrastructure

CREATE TABLE users (
  user_id INT PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(150) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  mobile VARCHAR(20) NOT NULL UNIQUE,
  password VARCHAR(255) NOT NULL,
  role ENUM('admin', 'student', 'teacher') NOT NULL,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);


-- Academic Core Architecture

CREATE TABLE departments (
  department_id INT PRIMARY KEY AUTO_INCREMENT,
  department_name VARCHAR(150) NOT NULL UNIQUE,
  department_code VARCHAR(20) NOT NULL UNIQUE
);

CREATE TABLE batches (
  batch_id INT PRIMARY KEY AUTO_INCREMENT,
  department_id INT NOT NULL,
  batch_name VARCHAR(100) NOT NULL,
  session VARCHAR(50) NOT NULL,
  current_semester VARCHAR(50) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY unique_batch_session (department_id, batch_name, session),
  FOREIGN KEY (department_id) REFERENCES departments(department_id)
);

CREATE TABLE batch_semesters (
  batch_semester_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_id INT NOT NULL,
  semester VARCHAR(50) NOT NULL,
  year_number TINYINT NOT NULL DEFAULT 1,
  semester_number TINYINT NOT NULL DEFAULT 1,
  semester_in_year TINYINT NOT NULL DEFAULT 1,
  academic_status ENUM(
    'not_started',
    'running',
    'classes_completed',
    'exam_running',
    'marks_processing',
    'result_generated',
    'published',
    'semester_completed'
  ) DEFAULT 'not_started',
  class_completed_at TIMESTAMP NULL,
  exam_completed_at TIMESTAMP NULL,
  result_published_at TIMESTAMP NULL,
  semester_completed_at TIMESTAMP NULL,
  UNIQUE KEY unique_batch_semester (batch_id, semester),
  KEY idx_batch_semesters_numbers (batch_id, semester_number),
  FOREIGN KEY (batch_id) REFERENCES batches(batch_id)
);


-- Human Resource Entities

CREATE TABLE students (
  student_id INT PRIMARY KEY AUTO_INCREMENT,
  user_id INT NOT NULL UNIQUE,
  department_id INT NOT NULL,
  batch_id INT NOT NULL,
  registration_no VARCHAR(100) NOT NULL UNIQUE,
  exam_roll VARCHAR(100) NOT NULL UNIQUE,

  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (department_id) REFERENCES departments(department_id),
  FOREIGN KEY (batch_id) REFERENCES batches(batch_id)
);

CREATE TABLE teachers (
  teacher_id INT PRIMARY KEY AUTO_INCREMENT,
  user_id INT NOT NULL UNIQUE,
  department_id INT NOT NULL,
  designation VARCHAR(100),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (department_id) REFERENCES departments(department_id)
);


-- Syllabus & Assignments Management

CREATE TABLE courses (
  course_id INT PRIMARY KEY AUTO_INCREMENT,
  department_id INT NOT NULL,
  course_code VARCHAR(50) NOT NULL UNIQUE,
  course_title VARCHAR(200) NOT NULL,
  academic_year TINYINT NOT NULL DEFAULT 1,
  semester_in_year TINYINT NOT NULL DEFAULT 1,
  semester_number TINYINT NOT NULL DEFAULT 1,
  credit DECIMAL(4,2) NOT NULL,
  course_type ENUM('theory', 'lab') NOT NULL,
  linked_theory_course_id INT NULL,
  KEY idx_courses_curriculum (department_id, semester_number, course_type),
  KEY idx_courses_linked_theory (linked_theory_course_id),
  FOREIGN KEY (department_id) REFERENCES departments(department_id),
  FOREIGN KEY (linked_theory_course_id) REFERENCES courses(course_id) ON DELETE SET NULL
);

CREATE TABLE chairman_assignments (
  chairman_assignment_id INT PRIMARY KEY AUTO_INCREMENT,
  department_id INT NOT NULL,
  chairman_id INT NOT NULL,
  assigned_by INT NOT NULL,
  is_active BOOLEAN DEFAULT TRUE,
  assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (department_id) REFERENCES departments(department_id),
  FOREIGN KEY (chairman_id) REFERENCES teachers(teacher_id),
  FOREIGN KEY (assigned_by) REFERENCES users(user_id)
);

CREATE TABLE exam_coordinator_assignments (
  coordinator_assignment_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_semester_id INT NOT NULL UNIQUE,
  exam_coordinator_id INT NOT NULL,
  assigned_by INT NOT NULL,
  assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (batch_semester_id) REFERENCES batch_semesters(batch_semester_id),
  FOREIGN KEY (exam_coordinator_id) REFERENCES teachers(teacher_id),
  FOREIGN KEY (assigned_by) REFERENCES users(user_id)
);

CREATE TABLE tabulators (
  tabulator_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_semester_id INT NOT NULL UNIQUE,
  tabulator_1_id INT NOT NULL,
  tabulator_2_id INT NOT NULL,
  assigned_by INT NOT NULL,
  assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (batch_semester_id) REFERENCES batch_semesters(batch_semester_id),
  FOREIGN KEY (tabulator_1_id) REFERENCES teachers(teacher_id),
  FOREIGN KEY (tabulator_2_id) REFERENCES teachers(teacher_id),
  FOREIGN KEY (assigned_by) REFERENCES users(user_id),
  CONSTRAINT chk_different_tabulators CHECK (tabulator_1_id <> tabulator_2_id)
);

CREATE TABLE course_offerings (
  offering_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_semester_id INT NOT NULL,
  course_id INT NOT NULL,
  course_teacher_id INT NOT NULL,
  status ENUM(
    'draft',
    'running',
    'class_completed',
    'mark_entry',
    'locked',
    'submitted',
    'verified'
  ) DEFAULT 'draft',
  is_class_completed BOOLEAN DEFAULT FALSE,
  class_completed_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY unique_course_offering (batch_semester_id, course_id),
  FOREIGN KEY (batch_semester_id) REFERENCES batch_semesters(batch_semester_id),
  FOREIGN KEY (course_id) REFERENCES courses(course_id),
  FOREIGN KEY (course_teacher_id) REFERENCES teachers(teacher_id)
);

CREATE TABLE enrollments (
  enrollment_id INT PRIMARY KEY AUTO_INCREMENT,
  student_id INT NOT NULL,
  offering_id INT NOT NULL,
  registration_status ENUM('registered', 'added', 'dropped') NOT NULL DEFAULT 'registered',
  registration_type ENUM('regular', 'retake', 'improvement') NOT NULL DEFAULT 'regular',
  retake_of_enrollment_id INT NULL,
  registered_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  dropped_at DATETIME NULL,
  UNIQUE KEY unique_enrollment (student_id, offering_id),
  KEY idx_enrollments_registration_status (registration_status, registration_type),
  FOREIGN KEY (student_id) REFERENCES students(student_id) ON DELETE CASCADE,
  FOREIGN KEY (offering_id) REFERENCES course_offerings(offering_id) ON DELETE CASCADE,
  FOREIGN KEY (retake_of_enrollment_id) REFERENCES enrollments(enrollment_id) ON DELETE SET NULL
);

CREATE TABLE course_registration_requests (
  request_id INT PRIMARY KEY AUTO_INCREMENT,
  student_id INT NOT NULL,
  offering_id INT NOT NULL,
  request_type ENUM('add', 'drop', 'retake', 'improvement') NOT NULL,
  reason TEXT NULL,
  status ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  decided_by INT NULL,
  decided_at TIMESTAMP NULL,
  -- Retake/Improvement extended workflow
  enrollment_id INT NULL,
  chairman_status ENUM('pending_chairman','chairman_approved','chairman_rejected','published') NULL DEFAULT NULL,
  tabulator_submitted_at TIMESTAMP NULL DEFAULT NULL,
  chairman_decided_by INT NULL,
  chairman_decided_at TIMESTAMP NULL,
  capped_total_marks DECIMAL(5,2) NULL DEFAULT NULL,
  capped_letter_grade VARCHAR(10) NULL DEFAULT NULL,
  capped_grade_point DECIMAL(3,2) NULL DEFAULT NULL,
  FOREIGN KEY (student_id) REFERENCES students(student_id) ON DELETE CASCADE,
  FOREIGN KEY (offering_id) REFERENCES course_offerings(offering_id) ON DELETE CASCADE,
  FOREIGN KEY (decided_by) REFERENCES users(user_id) ON DELETE SET NULL,
  FOREIGN KEY (enrollment_id) REFERENCES enrollments(enrollment_id) ON DELETE SET NULL,
  FOREIGN KEY (chairman_decided_by) REFERENCES users(user_id) ON DELETE SET NULL
);


-- Mark Entry & Evaluation Pipeline

CREATE TABLE component_marks (
  component_mark_id INT PRIMARY KEY AUTO_INCREMENT,
  enrollment_id INT NOT NULL UNIQUE,
  attendance_mark DECIMAL(5,2) DEFAULT NULL,
  ct_mark DECIMAL(5,2) DEFAULT NULL,
  mid_mark DECIMAL(5,2) DEFAULT NULL,
  continuous_lab_performance_mark DECIMAL(5,2) DEFAULT NULL,
  overall_assessment_mark DECIMAL(5,2) DEFAULT 0,
  is_submitted BOOLEAN DEFAULT FALSE,
  is_locked BOOLEAN DEFAULT FALSE,
  attendance_submitted BOOLEAN NOT NULL DEFAULT FALSE,
  attendance_locked BOOLEAN NOT NULL DEFAULT FALSE,
  ct_submitted BOOLEAN NOT NULL DEFAULT FALSE,
  ct_locked BOOLEAN NOT NULL DEFAULT FALSE,
  mid_submitted BOOLEAN NOT NULL DEFAULT FALSE,
  mid_locked BOOLEAN NOT NULL DEFAULT FALSE,
  lab_performance_submitted BOOLEAN NOT NULL DEFAULT FALSE,
  lab_performance_locked BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by INT NOT NULL,
  submitted_at TIMESTAMP NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (enrollment_id) REFERENCES enrollments(enrollment_id) ON DELETE CASCADE,
  FOREIGN KEY (updated_by) REFERENCES teachers(teacher_id)
);

CREATE TABLE final_exam_marks (
  final_mark_id INT PRIMARY KEY AUTO_INCREMENT,
  enrollment_id INT NOT NULL UNIQUE,
  first_examiner_mark DECIMAL(5,2) DEFAULT NULL,
  first_examiner_submitted BOOLEAN DEFAULT FALSE,
  first_examiner_locked BOOLEAN DEFAULT FALSE,
  first_examiner_entered_by INT NULL,
  first_examiner_submitted_at TIMESTAMP NULL,
  second_examiner_mark DECIMAL(5,2) DEFAULT NULL,
  second_examiner_entered_by INT NULL,
  second_examiner_locked BOOLEAN DEFAULT FALSE,
  second_examiner_entered_at TIMESTAMP NULL,
  third_examiner_mark DECIMAL(5,2) DEFAULT NULL,
  third_examiner_entered_by INT NULL,
  third_examiner_locked BOOLEAN DEFAULT FALSE,
  third_examiner_entered_at TIMESTAMP NULL,
  difference_value DECIMAL(5,2) DEFAULT NULL,
  difference_percentage DECIMAL(5,2) DEFAULT NULL,
  is_third_examiner_required BOOLEAN DEFAULT FALSE,
  is_batch_third_examiner BOOLEAN DEFAULT FALSE,
  final_exam_average DECIMAL(5,2) DEFAULT NULL,
  final_exam_mark DECIMAL(5,2) DEFAULT NULL,
  grand_total DECIMAL(5,2) DEFAULT NULL,
  is_finalized BOOLEAN DEFAULT FALSE,
  finalized_by INT NULL, -- Evaluated by authorized teacher (Tabulator/Coordinator)
  finalized_at TIMESTAMP NULL,
  FOREIGN KEY (enrollment_id) REFERENCES enrollments(enrollment_id) ON DELETE CASCADE,
  FOREIGN KEY (first_examiner_entered_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (second_examiner_entered_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (third_examiner_entered_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (finalized_by) REFERENCES teachers(teacher_id)
);

CREATE TABLE mark_submission_deadlines (
  deadline_id INT PRIMARY KEY AUTO_INCREMENT,
  offering_id INT NOT NULL UNIQUE,
  deadline_at DATETIME NOT NULL,
  set_by INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (offering_id) REFERENCES course_offerings(offering_id) ON DELETE CASCADE,
  FOREIGN KEY (set_by) REFERENCES teachers(teacher_id)
);


-- Discrepancy & Workflow Exception Management

CREATE TABLE third_examiner_requests (
  request_id INT PRIMARY KEY AUTO_INCREMENT,
  offering_id INT NOT NULL,
  request_scope ENUM('student_wise', 'batch_wise') NOT NULL,
  total_students INT DEFAULT 0,
  required_students_count INT DEFAULT 0,
  required_percentage DECIMAL(5,2) DEFAULT 0,
  requested_by INT NOT NULL,
  approved_by INT NULL,
  status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
  requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  decided_at TIMESTAMP NULL,
  FOREIGN KEY (offering_id) REFERENCES course_offerings(offering_id) ON DELETE CASCADE,
  FOREIGN KEY (requested_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (approved_by) REFERENCES teachers(teacher_id)
);

CREATE TABLE third_examiner_request_students (
  id INT PRIMARY KEY AUTO_INCREMENT,
  request_id INT NOT NULL,
  enrollment_id INT NOT NULL,
  UNIQUE KEY unique_request_student (request_id, enrollment_id),
  FOREIGN KEY (request_id) REFERENCES third_examiner_requests(request_id) ON DELETE CASCADE,
  FOREIGN KEY (enrollment_id) REFERENCES enrollments(enrollment_id) ON DELETE CASCADE
);

CREATE TABLE tabulation_status (
  tabulation_status_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_semester_id INT NOT NULL UNIQUE,
  tabulator_id INT NOT NULL,
  status ENUM(
    'pending',
    'in_progress',
    'submitted',
    'recheck_requested',
    'resubmitted',
    'verified'
  ) DEFAULT 'pending',
  submitted_by INT NULL,
  submitted_at TIMESTAMP NULL,
  verified_by INT NULL,
  verified_at TIMESTAMP NULL,
  FOREIGN KEY (batch_semester_id) REFERENCES batch_semesters(batch_semester_id) ON DELETE CASCADE,
  FOREIGN KEY (tabulator_id) REFERENCES tabulators(tabulator_id),
  FOREIGN KEY (submitted_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (verified_by) REFERENCES teachers(teacher_id)
);

CREATE TABLE recheck_requests (
  recheck_request_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_semester_id INT NOT NULL,
  offering_id INT NULL,
  enrollment_id INT NULL,
  reason TEXT NOT NULL,
  requested_by INT NOT NULL,
  status ENUM('pending', 'resolved') DEFAULT 'pending',
  requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  resolved_at TIMESTAMP NULL,
  FOREIGN KEY (batch_semester_id) REFERENCES batch_semesters(batch_semester_id) ON DELETE CASCADE,
  FOREIGN KEY (offering_id) REFERENCES course_offerings(offering_id) ON DELETE SET NULL,
  FOREIGN KEY (enrollment_id) REFERENCES enrollments(enrollment_id) ON DELETE SET NULL,
  FOREIGN KEY (requested_by) REFERENCES teachers(teacher_id)
);

CREATE TABLE unlock_requests (
  unlock_request_id INT PRIMARY KEY AUTO_INCREMENT,
  requested_by INT NOT NULL,
  approved_by INT NULL,
  reference_type ENUM(
    'component_mark',
    'final_mark',
    'tabulation',
    'result_batch'
  ) NOT NULL,
  reference_id INT NOT NULL,
  reason TEXT NOT NULL,
  status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
  requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  decided_at TIMESTAMP NULL,
  FOREIGN KEY (requested_by) REFERENCES users(user_id),
  FOREIGN KEY (approved_by) REFERENCES users(user_id)
);


-- Publication Ledger & Grade Sheets

CREATE TABLE result_batch (
  result_batch_id INT PRIMARY KEY AUTO_INCREMENT,
  batch_semester_id INT NOT NULL UNIQUE,
  tabulator_id INT NOT NULL,
  coordinator_id INT NOT NULL,
  chairman_id INT NULL,
  status ENUM(
    'draft',
    'tabulation_submitted',
    'recheck_requested',
    'verified',
    'generated',
    'pending_chairman_approval',
    'approved',
    'published',
    'rejected'
  ) DEFAULT 'draft',
  generated_by INT NULL,
  approved_by INT NULL,
  published_by INT NULL,
  generated_at TIMESTAMP NULL,
  approved_at TIMESTAMP NULL,
  published_at TIMESTAMP NULL,
  FOREIGN KEY (batch_semester_id) REFERENCES batch_semesters(batch_semester_id) ON DELETE CASCADE,
  FOREIGN KEY (tabulator_id) REFERENCES tabulators(tabulator_id),
  FOREIGN KEY (coordinator_id) REFERENCES teachers(teacher_id),
  FOREIGN KEY (chairman_id) REFERENCES teachers(teacher_id),
  FOREIGN KEY (generated_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (approved_by) REFERENCES teachers(teacher_id),
  FOREIGN KEY (published_by) REFERENCES teachers(teacher_id)
);

CREATE TABLE result_summary (
  result_id INT PRIMARY KEY AUTO_INCREMENT,
  student_id INT NOT NULL,
  result_batch_id INT NOT NULL,
  total_credit DECIMAL(6,2) NOT NULL,
  earned_credit DECIMAL(6,2) NOT NULL,
  sgpa DECIMAL(4,2) NOT NULL,
  cgpa DECIMAL(4,2) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY unique_student_result (student_id, result_batch_id),
  FOREIGN KEY (student_id) REFERENCES students(student_id) ON DELETE CASCADE,
  FOREIGN KEY (result_batch_id) REFERENCES result_batch(result_batch_id) ON DELETE CASCADE
);

CREATE TABLE result_details (
  result_details_id INT PRIMARY KEY AUTO_INCREMENT,
  result_id INT NOT NULL,
  offering_id INT NOT NULL,
  attendance_mark DECIMAL(5,2) DEFAULT NULL,
  ct_mark DECIMAL(5,2) DEFAULT NULL,
  mid_mark DECIMAL(5,2) DEFAULT NULL,
  continuous_lab_performance_mark DECIMAL(5,2) DEFAULT NULL,
  overall_assessment_mark DECIMAL(5,2) NOT NULL,
  total_marks DECIMAL(5,2) NOT NULL,
  letter_grade VARCHAR(10) NOT NULL,
  grade_point DECIMAL(3,2) NOT NULL,
  earned_credit DECIMAL(4,2) NOT NULL,
  attempt_type ENUM('regular', 'retake', 'improvement') NOT NULL DEFAULT 'regular',
  is_failed BOOLEAN NOT NULL DEFAULT FALSE,
  remarks VARCHAR(100) NULL,
  UNIQUE KEY unique_result_course (result_id, offering_id),
  FOREIGN KEY (result_id) REFERENCES result_summary(result_id) ON DELETE CASCADE,
  FOREIGN KEY (offering_id) REFERENCES course_offerings(offering_id)
);

CREATE TABLE student_graduation_status (
  student_id INT PRIMARY KEY,
  total_required_credit DECIMAL(7,2) NOT NULL DEFAULT 0,
  completed_credit DECIMAL(7,2) NOT NULL DEFAULT 0,
  cgpa DECIMAL(4,2) NOT NULL DEFAULT 0,
  failed_courses INT NOT NULL DEFAULT 0,
  status ENUM('in_progress', 'eligible', 'graduated', 'withheld') NOT NULL DEFAULT 'in_progress',
  evaluated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  graduated_at TIMESTAMP NULL,
  FOREIGN KEY (student_id) REFERENCES students(student_id) ON DELETE CASCADE
);


-- Governance & Security Logging

CREATE TABLE grading_system (
  grade_id INT PRIMARY KEY AUTO_INCREMENT,
  min_mark DECIMAL(5,2) NOT NULL,
  max_mark DECIMAL(5,2) NOT NULL,
  letter_grade VARCHAR(10) NOT NULL,
  grade_point DECIMAL(3,2) NOT NULL
);

CREATE TABLE audit_log (
  log_id INT PRIMARY KEY AUTO_INCREMENT,
  user_id INT NOT NULL,
  action_type VARCHAR(100) NOT NULL,
  table_name VARCHAR(100) NOT NULL,
  record_id INT NOT NULL,
  old_value JSON NULL,
  new_value JSON NULL,
  action_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);


-- Production Seed Injections

INSERT INTO grading_system (min_mark, max_mark, letter_grade, grade_point) VALUES
(80.00, 100.00, 'A+', 4.00),
(75.00, 79.00,  'A',  3.75),
(70.00, 74.00,  'A-', 3.50),
(65.00, 69.00,  'B+', 3.25),
(60.00, 64.00,  'B',  3.00),
(55.00, 59.00,  'B-', 2.75),
(50.00, 54.00,  'C+', 2.50),
(45.00, 49.00,  'C',  2.25),
(40.00, 44.00,  'D',  2.00),
(0.00,  39.00,  'F',  0.00);

-- System Default Administrator Initialization
INSERT INTO users (user_id, name, email, mobile, password, role, is_active)
VALUES (1, 'System Admin', 'admin@example.com', '01000000000', '$2a$10$UAr0/E23E6cdKfqNT5fZqOvNmbh.CPXnTOkzrmjb4A4f7v/kZEF56', 'admin', TRUE);
