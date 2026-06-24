import bcrypt from "bcryptjs";
import pool from "../config/db.js";
import { logAudit } from "../services/auditService.js";

const VALID_USER_ROLES = new Set(["admin", "teacher", "student"]);
const VALID_SEMESTER_STATUSES = new Set([
  "not_started",
  "running",
  "classes_completed",
  "exam_running",
  "marks_processing",
  "result_generated",
  "published",
  "semester_completed"
]);
const VALID_COURSE_TYPES = new Set(["theory", "lab"]);
const MAX_REGULAR_COURSE_SEMESTER = 8;
const OPTIONAL_COURSE_SEMESTER = 9;
const OPTIONAL_COURSE_ACADEMIC_YEAR = 5;
const OPTIONAL_COURSE_SEMESTER_IN_YEAR = 1;

const coursePlacementFromSemester = (semesterNumber) => {
  const number = Number(semesterNumber);
  if (!Number.isInteger(number)) return null;
  if (number === OPTIONAL_COURSE_SEMESTER) {
    return {
      academicYear: OPTIONAL_COURSE_ACADEMIC_YEAR,
      semesterInYear: OPTIONAL_COURSE_SEMESTER_IN_YEAR,
      semesterNumber: OPTIONAL_COURSE_SEMESTER
    };
  }
  if (number < 1 || number > MAX_REGULAR_COURSE_SEMESTER) return null;
  return {
    academicYear: Math.ceil(number / 2),
    semesterInYear: ((number - 1) % 2) + 1,
    semesterNumber: number
  };
};

const parseSemesterNumber = (value) => {
  const direct = toId(value);
  if (direct) return direct;
  const match = cleanText(value).match(/semester\s*(\d+)/i);
  return match ? toId(match[1]) : null;
};

const semesterParts = (semesterNumber) => ({
  yearNumber: Math.ceil(Number(semesterNumber) / 2),
  semesterInYear: ((Number(semesterNumber) - 1) % 2) + 1
});

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data
  });
};

const cleanText = (value) => String(value ?? "").trim();

const optionalText = (value) => {
  const cleaned = cleanText(value);
  return cleaned || null;
};

const toId = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

const toBool = (value, fallback = true) => {
  if (value === undefined || value === null || value === "") return Boolean(fallback);
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on", "active"].includes(String(value).toLowerCase());
};

const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

const isMobile = (value) => /^[0-9+\-\s()]{6,20}$/.test(value);

const dbMessage = (error) => {
  if (error?.code === "ECONNREFUSED") {
    return {
      status: 500,
      message: "Database connection failed. Check that MySQL is running and DB_HOST/DB_PORT are correct."
    };
  }
  if (error?.code === "ER_DUP_ENTRY") {
    return {
      status: 409,
      message: "A record with the same unique value already exists."
    };
  }
  if (error?.code === "ER_NO_REFERENCED_ROW_2") {
    return {
      status: 400,
      message: "The selected related record does not exist."
    };
  }
  if (error?.code === "ER_ROW_IS_REFERENCED_2") {
    return {
      status: 409,
      message: "This record is already used by other records and cannot be deleted safely."
    };
  }
  if (error?.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
    return {
      status: 400,
      message: "The submitted data violates a database rule."
    };
  }
  return { status: 500, message: error.message || "Unexpected server error." };
};

const sendDbError = (res, error) => {
  const mapped = dbMessage(error);
  return send(res, mapped.status, false, mapped.message);
};

const getOne = async (sql, params = [], connection = pool) => {
  const [rows] = await connection.execute(sql, params);
  return rows[0] || null;
};

const requireTeacher = async (teacherId, connection = pool) => {
  const teacher = await getOne(
    `SELECT t.teacher_id, t.department_id, u.is_active
     FROM teachers t
     JOIN users u ON u.user_id = t.user_id
     WHERE t.teacher_id = ?`,
    [teacherId],
    connection
  );
  return teacher?.is_active ? teacher : null;
};

const parseJson = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const audit = async (req, actionType, tableName, recordId, oldValue = null, newValue = null) => {
  await logAudit({
    userId: req.session.user.user_id,
    actionType,
    tableName,
    recordId,
    oldValue,
    newValue
  });
};

// When admin opens the dashboard, this backend loads the main count cards.
export const adminDashboard = async (req, res) => {
  try {
    const [[students]] = await pool.execute(`SELECT COUNT(*) AS total FROM students`);
    const [[teachers]] = await pool.execute(`SELECT COUNT(*) AS total FROM teachers`);
    const [[batches]] = await pool.execute(`SELECT COUNT(*) AS total FROM batches`);
    const [[semesters]] = await pool.execute(`SELECT COUNT(*) AS total FROM batch_semesters`);
    const [[subjects]] = await pool.execute(`SELECT COUNT(*) AS total FROM courses`);
    const [[publishedResults]] = await pool.execute(
      `SELECT COUNT(*) AS total FROM result_batch WHERE status = 'published'`
    );
    return send(res, 200, true, "Admin dashboard loaded.", {
      counts: {
        students: students.total,
        teachers: teachers.total,
        batches: batches.total,
        semesters: semesters.total,
        subjects: subjects.total,
        published_results: publishedResults.total
      }
    });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin pages need dropdowns, this backend loads departments, batches, semesters, teachers, and courses.
export const adminMeta = async (req, res) => {
  try {
    const [departments] = await pool.execute(`SELECT * FROM departments ORDER BY department_code`);
    const [batches] = await pool.execute(
      `SELECT b.*, d.department_name, d.department_code
       FROM batches b
       JOIN departments d ON d.department_id = b.department_id
       ORDER BY b.created_at DESC`
    );
    const [semesters] = await pool.execute(
      `SELECT bs.*, b.batch_name, b.session, d.department_code, d.department_name
       FROM batch_semesters bs
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       ORDER BY bs.batch_semester_id DESC`
    );
    const [teachers] = await pool.execute(
      `SELECT t.teacher_id, t.department_id, u.name, u.email, d.department_code, t.designation
       FROM teachers t
       JOIN users u ON u.user_id = t.user_id
       JOIN departments d ON d.department_id = t.department_id
       WHERE u.is_active = TRUE
       ORDER BY u.name`
    );
    const [courses] = await pool.execute(
      `SELECT c.*, d.department_code, d.department_name
       FROM courses c
       JOIN departments d ON d.department_id = c.department_id
       ORDER BY c.course_code`
    );

    return send(res, 200, true, "Admin metadata loaded.", {
      departments,
      batches,
      semesters,
      teachers,
      courses
    });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin opens User Management, this backend loads all user accounts and profiles.
export const listUsers = async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT u.user_id, u.name, u.email, u.mobile, u.role, u.is_active, u.created_at,
              s.student_id, s.batch_id, s.registration_no, s.exam_roll, s.department_id AS student_department_id,
              sd.department_code AS student_department_code, sd.department_name AS student_department_name,
              t.teacher_id, t.department_id, t.designation,
              d.department_code AS teacher_department_code,
              b.batch_name, b.session,
              (SELECT COUNT(*) FROM course_offerings co WHERE co.course_teacher_id = t.teacher_id) AS course_teacher_count,
              (SELECT COUNT(*) FROM tabulators tb WHERE tb.tabulator_1_id = t.teacher_id OR tb.tabulator_2_id = t.teacher_id) AS tabulator_count,
              (SELECT COUNT(*) FROM exam_coordinator_assignments eca WHERE eca.exam_coordinator_id = t.teacher_id) AS coordinator_count,
              (SELECT COUNT(*) FROM chairman_assignments ca WHERE ca.chairman_id = t.teacher_id AND ca.is_active = TRUE) AS chairman_count
       FROM users u
       LEFT JOIN students s ON s.user_id = u.user_id
       LEFT JOIN departments sd ON sd.department_id = s.department_id
       LEFT JOIN batches b ON b.batch_id = s.batch_id
       LEFT JOIN teachers t ON t.user_id = u.user_id
       LEFT JOIN departments d ON d.department_id = t.department_id
       ORDER BY u.created_at DESC`
    );
    return send(res, 200, true, "Users loaded.", rows);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Create User, this backend creates the user and related teacher or student profile.
export const createUser = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const name = cleanText(req.body.name);
    const email = cleanText(req.body.email).toLowerCase();
    const mobile = cleanText(req.body.mobile);
    const password = String(req.body.password ?? "");
    const role = cleanText(req.body.role).toLowerCase();
    const departmentId = toId(req.body.department_id);
    const batchId = toId(req.body.batch_id);
    const designation = optionalText(req.body.designation);
    const registrationNo = cleanText(req.body.registration_no);
    const examRoll = cleanText(req.body.exam_roll);
    const studentDepartmentId = toId(req.body.student_department_id);

    if (!name || !email || !mobile || !password || !role) {
      return send(res, 400, false, "Name, email, mobile, password, and role are required.");
    }
    if (!isEmail(email)) return send(res, 400, false, "A valid email address is required.");
    if (!isMobile(mobile)) return send(res, 400, false, "A valid mobile number is required.");
    if (password.length < 6) return send(res, 400, false, "Password must be at least 6 characters.");
    if (!VALID_USER_ROLES.has(role)) {
      return send(
        res,
        400,
        false,
        "User role must be admin, teacher, or student. Tabulator, exam coordinator, and chairman are assigned to teacher accounts."
      );
    }
    if (role === "teacher" && !departmentId) {
      return send(res, 400, false, "Department is required for teacher profile.");
    }
    if (role === "student" && (!batchId || !registrationNo || !examRoll || !studentDepartmentId)) {
      return send(res, 400, false, "Batch, registration number, exam roll, and department are required for student profile.");
    }

    await connection.beginTransaction();
    const hashedPassword = await bcrypt.hash(password, 10);
    const [userResult] = await connection.execute(
      `INSERT INTO users (name, email, mobile, password, role, is_active)
       VALUES (?, ?, ?, ?, ?, TRUE)`,
      [name, email, mobile, hashedPassword, role]
    );

    let profileId = null;
    if (role === "teacher") {
      const [teacherResult] = await connection.execute(
        `INSERT INTO teachers (user_id, department_id, designation)
         VALUES (?, ?, ?)`,
        [userResult.insertId, departmentId, designation]
      );
      profileId = teacherResult.insertId;
    }

    if (role === "student") {
      const [studentResult] = await connection.execute(
        `INSERT INTO students (user_id, batch_id, registration_no, exam_roll, department_id)
         VALUES (?, ?, ?, ?, ?)`,
        [userResult.insertId, batchId, registrationNo, examRoll, studentDepartmentId]
      );
      profileId = studentResult.insertId;
    }

    await connection.commit();
    await audit(req, "create_user", "users", userResult.insertId, null, {
      name,
      email,
      mobile,
      role
    });

    return send(res, 201, true, "User created successfully.", {
      user_id: userResult.insertId,
      profile_id: profileId
    });
  } catch (error) {
    await connection.rollback();
    return sendDbError(res, error);
  } finally {
    connection.release();
  }
};

// When admin submits an edited user, this backend updates the account and profile details.
export const updateUser = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const userId = toId(req.params.userId);
    if (!userId) return send(res, 400, false, "Valid user id is required.");

    const oldUser = await getOne(
      `SELECT user_id, name, email, mobile, role, is_active FROM users WHERE user_id = ?`,
      [userId],
      connection
    );
    if (!oldUser) return send(res, 404, false, "User not found.");

    const nextRole = cleanText(req.body.role || oldUser.role).toLowerCase();
    if (nextRole !== oldUser.role) {
      return send(
        res,
        400,
        false,
        "Base user role cannot be changed after creation. Assign tabulator, exam coordinator, or chairman responsibilities to teacher accounts instead."
      );
    }

    const name = cleanText(req.body.name || oldUser.name);
    const email = cleanText(req.body.email || oldUser.email).toLowerCase();
    const mobile = cleanText(req.body.mobile || oldUser.mobile);
    const isActive = toBool(req.body.is_active, oldUser.is_active);
    const password = String(req.body.password ?? "");

    if (!name || !email || !mobile) {
      return send(res, 400, false, "Name, email, and mobile are required.");
    }
    if (!isEmail(email)) return send(res, 400, false, "A valid email address is required.");
    if (!isMobile(mobile)) return send(res, 400, false, "A valid mobile number is required.");
    if (password && password.length < 6) {
      return send(res, 400, false, "Password must be at least 6 characters.");
    }

    const departmentId = oldUser.role === "teacher" ? toId(req.body.department_id) : null;
    const designation = oldUser.role === "teacher" ? optionalText(req.body.designation) : null;
    const batchId = oldUser.role === "student" ? toId(req.body.batch_id) : null;
    const registrationNo = oldUser.role === "student" ? cleanText(req.body.registration_no) : null;
    const examRoll = oldUser.role === "student" ? cleanText(req.body.exam_roll) : null;
    const studentDepartmentId = oldUser.role === "student" ? toId(req.body.student_department_id) : null;

    if (oldUser.role === "teacher" && !departmentId) {
      return send(res, 400, false, "Department is required for teacher profile.");
    }
    if (oldUser.role === "student" && (!batchId || !registrationNo || !examRoll || !studentDepartmentId)) {
      return send(res, 400, false, "Batch, registration number, exam roll, and department are required for student profile.");
    }

    await connection.beginTransaction();
    if (password) {
      const hashedPassword = await bcrypt.hash(password, 10);
      await connection.execute(
        `UPDATE users
         SET name = ?, email = ?, mobile = ?, password = ?, is_active = ?
         WHERE user_id = ?`,
        [name, email, mobile, hashedPassword, isActive, userId]
      );
    } else {
      await connection.execute(
        `UPDATE users
         SET name = ?, email = ?, mobile = ?, is_active = ?
         WHERE user_id = ?`,
        [name, email, mobile, isActive, userId]
      );
    }

    if (oldUser.role === "teacher") {
      const teacher = await getOne(`SELECT teacher_id FROM teachers WHERE user_id = ?`, [userId], connection);
      if (teacher) {
        await connection.execute(
          `UPDATE teachers SET department_id = ?, designation = ? WHERE user_id = ?`,
          [departmentId, designation, userId]
        );
      } else {
        await connection.execute(
          `INSERT INTO teachers (user_id, department_id, designation) VALUES (?, ?, ?)`,
          [userId, departmentId, designation]
        );
      }
    }

    if (oldUser.role === "student") {
      const student = await getOne(`SELECT student_id FROM students WHERE user_id = ?`, [userId], connection);
      if (student) {
        await connection.execute(
          `UPDATE students
           SET batch_id = ?, registration_no = ?, exam_roll = ?, department_id = ?
           WHERE user_id = ?`,
          [batchId, registrationNo, examRoll, studentDepartmentId, userId]
        );
      } else {
        await connection.execute(
          `INSERT INTO students (user_id, batch_id, registration_no, exam_roll, department_id)
           VALUES (?, ?, ?, ?, ?)`,
          [userId, batchId, registrationNo, examRoll, studentDepartmentId]
        );
      }
    }

    await connection.commit();
    await audit(req, "update_user", "users", userId, oldUser, {
      ...req.body,
      password: password ? "[updated]" : undefined
    });
    return send(res, 200, true, "User updated successfully.");
  } catch (error) {
    await connection.rollback();
    return sendDbError(res, error);
  } finally {
    connection.release();
  }
};

// When admin clicks Delete User, this backend deletes or safely deactivates the account.
export const deleteUser = async (req, res) => {
  try {
    const userId = toId(req.params.userId);
    if (!userId) return send(res, 400, false, "Valid user id is required.");
    if (Number(req.session.user.user_id) === userId) {
      return send(res, 400, false, "You cannot delete your own active session account.");
    }

    const user = await getOne(`SELECT user_id, role FROM users WHERE user_id = ?`, [userId]);
    if (!user) return send(res, 404, false, "User not found.");

    if (user.role === "admin") {
      const [[admins]] = await pool.execute(
        `SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND is_active = TRUE`
      );
      if (admins.total <= 1) return send(res, 400, false, "At least one active admin account must remain.");
    }

    try {
      await pool.execute(`DELETE FROM users WHERE user_id = ?`, [userId]);
      await audit(req, "delete_user", "users", userId, user, null);
      return send(res, 200, true, "User deleted successfully.");
    } catch (error) {
      if (error?.code !== "ER_ROW_IS_REFERENCED_2") throw error;
      await pool.execute(`UPDATE users SET is_active = FALSE WHERE user_id = ?`, [userId]);
      await audit(req, "deactivate_user", "users", userId, user, { is_active: false });
      return send(res, 200, true, "User has linked records, so the account was safely deactivated.");
    }
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin opens Department Management, this backend loads all departments.
export const listDepartments = async (req, res) => {
  try {
    const [rows] = await pool.execute(`SELECT * FROM departments ORDER BY department_code`);
    return send(res, 200, true, "Departments loaded.", rows);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin submits Department form, this backend creates or updates the department.
export const saveDepartment = async (req, res) => {
  try {
    const departmentId = toId(req.body.department_id || req.params.departmentId);
    const departmentName = cleanText(req.body.department_name);
    const departmentCode = cleanText(req.body.department_code).toUpperCase();
    if (!departmentName || !departmentCode) {
      return send(res, 400, false, "Department name and code are required.");
    }

    let recordId = departmentId;
    if (departmentId) {
      const oldValue = await getOne(`SELECT * FROM departments WHERE department_id = ?`, [departmentId]);
      if (!oldValue) return send(res, 404, false, "Department not found.");
      await pool.execute(
        `UPDATE departments SET department_name = ?, department_code = ? WHERE department_id = ?`,
        [departmentName, departmentCode, departmentId]
      );
      await audit(req, "update_department", "departments", departmentId, oldValue, req.body);
    } else {
      const [result] = await pool.execute(
        `INSERT INTO departments (department_name, department_code) VALUES (?, ?)`,
        [departmentName, departmentCode]
      );
      recordId = result.insertId;
      await audit(req, "create_department", "departments", recordId, null, req.body);
    }

    return send(res, 200, true, "Department saved successfully.", { department_id: recordId });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Delete Department, this backend removes the selected department.
export const deleteDepartment = async (req, res) => {
  try {
    const departmentId = toId(req.params.departmentId);
    if (!departmentId) return send(res, 400, false, "Valid department id is required.");
    const oldValue = await getOne(`SELECT * FROM departments WHERE department_id = ?`, [departmentId]);
    if (!oldValue) return send(res, 404, false, "Department not found.");
    await pool.execute(`DELETE FROM departments WHERE department_id = ?`, [departmentId]);
    await audit(req, "delete_department", "departments", departmentId, oldValue, null);
    return send(res, 200, true, "Department deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin opens Batch Management, this backend loads batches with their current semesters.
export const listBatches = async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT b.*, d.department_name, d.department_code,
              COALESCE(
                (SELECT bs.semester
                 FROM batch_semesters bs
                 WHERE bs.batch_id = b.batch_id
                 ORDER BY bs.semester_number DESC
                 LIMIT 1),
                'No semester yet'
              ) AS current_semester
       FROM batches b
       JOIN departments d ON d.department_id = b.department_id
       ORDER BY b.created_at DESC`
    );
    const [semesters] = await pool.execute(
      `SELECT bs.*, b.batch_name, b.session, d.department_code
       FROM batch_semesters bs
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN departments d ON d.department_id = b.department_id
       ORDER BY bs.semester_number ASC`
    );
    return send(res, 200, true, "Batches loaded.", { batches: rows, semesters });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin submits Batch form, this backend creates or updates the batch.
export const saveBatch = async (req, res) => {
  try {
    const batchId = toId(req.body.batch_id || req.params.batchId);
    const departmentId = toId(req.body.department_id);
    const batchName = cleanText(req.body.batch_name);
    const session = cleanText(req.body.session);
    if (!departmentId || !batchName || !session) {
      return send(res, 400, false, "Department, batch name, and session are required.");
    }

    let recordId = batchId;
    if (batchId) {
      const oldValue = await getOne(`SELECT * FROM batches WHERE batch_id = ?`, [batchId]);
      if (!oldValue) return send(res, 404, false, "Batch not found.");
      await pool.execute(
        `UPDATE batches
         SET department_id = ?, batch_name = ?, session = ?
         WHERE batch_id = ?`,
        [departmentId, batchName, session, batchId]
      );
      await audit(req, "update_batch", "batches", batchId, oldValue, req.body);
    } else {
      const [result] = await pool.execute(
        `INSERT INTO batches (department_id, batch_name, session, current_semester)
         VALUES (?, ?, ?, ?)`,
        [departmentId, batchName, session, ""]
      );
      recordId = result.insertId;
      await audit(req, "create_batch", "batches", recordId, null, req.body);
    }
    return send(res, 200, true, "Batch saved successfully.", { batch_id: recordId });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Delete Batch, this backend removes the batch only when it is safe.
export const deleteBatch = async (req, res) => {
  try {
    const batchId = toId(req.params.batchId);
    if (!batchId) return send(res, 400, false, "Valid batch id is required.");
    const oldValue = await getOne(`SELECT * FROM batches WHERE batch_id = ?`, [batchId]);
    if (!oldValue) return send(res, 404, false, "Batch not found.");

    // Reject deletion if students are enrolled in this batch
    const [[studentCount]] = await pool.execute(
      `SELECT COUNT(*) AS total FROM students WHERE batch_id = ?`, [batchId]
    );
    if (studentCount.total > 0) {
      return send(res, 409, false, `Cannot delete this batch: ${studentCount.total} student(s) are enrolled in it.`);
    }

    // Get all semesters for this batch
    const [batchSems] = await pool.execute(
      `SELECT batch_semester_id FROM batch_semesters WHERE batch_id = ?`, [batchId]
    );

    // For each semester, delete dependents in correct order
    for (const sem of batchSems) {
      const sid = sem.batch_semester_id;
      // Delete course_offerings (cascades enrollments, marks, requests, deadlines, third_examiner)
      await pool.execute(`DELETE FROM course_offerings WHERE batch_semester_id = ?`, [sid]);
      // Delete exam coordinator assignment if exists
      await pool.execute(`DELETE FROM exam_coordinator_assignments WHERE batch_semester_id = ?`, [sid]);
      // Delete tabulators if exists (tabulation_status cascades from tabulators FK)
      await pool.execute(`DELETE FROM tabulators WHERE batch_semester_id = ?`, [sid]);
    }

    // Now delete all batch_semesters for this batch
    await pool.execute(`DELETE FROM batch_semesters WHERE batch_id = ?`, [batchId]);

    // Finally delete the batch
    await pool.execute(`DELETE FROM batches WHERE batch_id = ?`, [batchId]);
    await audit(req, "delete_batch", "batches", batchId, oldValue, null);
    return send(res, 200, true, "Batch deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin submits Semester form, this backend creates or updates the batch semester.
export const saveBatchSemester = async (req, res) => {
  try {
    // For PUT /semesters/:id use only the URL param to identify which record to update.
    // For POST /semesters there is no param, so batchSemesterId will be null → always creates.
    const batchSemesterId = toId(req.params.batchSemesterId);
    const batchId = toId(req.body.batch_id);
    const academicStatus = cleanText(req.body.academic_status || "not_started");
    if (!batchId) return send(res, 400, false, "Batch is required.");
    if (!VALID_SEMESTER_STATUSES.has(academicStatus)) {
      return send(res, 400, false, "Invalid semester status.");
    }

    let recordId = batchSemesterId;
    if (batchSemesterId) {
      // UPDATE path — editing an existing semester
      const oldValue = await getOne(
        `SELECT * FROM batch_semesters WHERE batch_semester_id = ?`,
        [batchSemesterId]
      );
      if (!oldValue) return send(res, 404, false, "Semester not found.");
      const semesterNumber = oldValue.semester_number;
      const semester = cleanText(`Semester ${semesterNumber}`);
      const { yearNumber, semesterInYear } = semesterParts(semesterNumber);
      await pool.execute(
        `UPDATE batch_semesters
         SET batch_id = ?, semester = ?, year_number = ?, semester_number = ?,
             semester_in_year = ?, academic_status = ?
         WHERE batch_semester_id = ?`,
        [batchId, semester, yearNumber, semesterNumber, semesterInYear, academicStatus, batchSemesterId]
      );
      await audit(req, "update_batch_semester", "batch_semesters", batchSemesterId, oldValue, req.body);
    } else {
      // CREATE path — creating a new semester for the batch
      // Get all existing semesters for this batch ordered by semester_number
      const [existing] = await pool.execute(
        `SELECT semester_number, academic_status FROM batch_semesters
         WHERE batch_id = ? ORDER BY semester_number ASC`,
        [batchId]
      );

      // Determine the next semester number
      const nextSemesterNumber = existing.length === 0 ? 1 : existing[existing.length - 1].semester_number + 1;

      // Enforce max 8 semesters
      if (nextSemesterNumber > 8) {
        return send(res, 400, false, "This batch has already reached the maximum of 8 semesters.");
      }

      // Enforce progression: previous semester must be completed before creating next
      if (existing.length > 0) {
        const lastSemester = existing[existing.length - 1];
        if (lastSemester.academic_status !== "semester_completed") {
          return send(
            res, 400, false,
            `Semester ${lastSemester.semester_number} must be completed before creating Semester ${nextSemesterNumber}.`
          );
        }
      }

      const semesterNumber = nextSemesterNumber;
      const semester = `Semester ${semesterNumber}`;
      const { yearNumber, semesterInYear } = semesterParts(semesterNumber);

      const [result] = await pool.execute(
        `INSERT INTO batch_semesters
          (batch_id, semester, year_number, semester_number, semester_in_year, academic_status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [batchId, semester, yearNumber, semesterNumber, semesterInYear, academicStatus]
      );
      recordId = result.insertId;
      await audit(req, "create_batch_semester", "batch_semesters", recordId, null, req.body);
    }
    return send(res, 200, true, "Semester saved successfully.", { batch_semester_id: recordId });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Delete Semester, this backend deletes the selected batch semester.
export const deleteBatchSemester = async (req, res) => {
  try {
    const batchSemesterId = toId(req.params.batchSemesterId);
    if (!batchSemesterId) return send(res, 400, false, "Valid semester id is required.");
    const oldValue = await getOne(
      `SELECT * FROM batch_semesters WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );
    if (!oldValue) return send(res, 404, false, "Semester not found.");
    await pool.execute(`DELETE FROM batch_semesters WHERE batch_semester_id = ?`, [batchSemesterId]);
    await audit(req, "delete_batch_semester", "batch_semesters", batchSemesterId, oldValue, null);
    return send(res, 200, true, "Semester deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin opens Course Management, this backend loads all curriculum courses.
export const listCourses = async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT c.*, d.department_name, d.department_code,
              tc.course_code AS linked_theory_course_code,
              tc.course_title AS linked_theory_course_title
       FROM courses c
       JOIN departments d ON d.department_id = c.department_id
       LEFT JOIN courses tc ON tc.course_id = c.linked_theory_course_id
       ORDER BY c.course_code`
    );
    return send(res, 200, true, "Courses loaded.", rows);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin submits Course form, this backend creates or updates a course.
export const saveCourse = async (req, res) => {
  try {
    const courseId = toId(req.body.course_id || req.params.courseId);
    let oldValue = null;
    if (courseId) {
      oldValue = await getOne(`SELECT * FROM courses WHERE course_id = ?`, [courseId]);
      if (!oldValue) return send(res, 404, false, "Course not found.");
    }

    const departmentId = toId(req.body.department_id);
    const courseCode = cleanText(req.body.course_code).toUpperCase();
    const courseTitle = cleanText(req.body.course_title);
    const credit = Number(req.body.credit);
    const courseType = cleanText(req.body.course_type).toLowerCase();
    const hasLinkedTheoryRequest = Object.prototype.hasOwnProperty.call(req.body, "linked_theory_course_id");
    const linkedTheoryCourseId = hasLinkedTheoryRequest
      ? toId(req.body.linked_theory_course_id)
      : toId(oldValue?.linked_theory_course_id);
    const requestedAcademicYear = toId(req.body.academic_year);
    const requestedSemesterInYear = toId(req.body.semester_in_year);
    const requestedSemesterNumber = toId(req.body.semester_number);
    const hasPlacementRequest = Boolean(
      requestedAcademicYear || requestedSemesterInYear || requestedSemesterNumber
    );
    const baseAcademicYear = requestedAcademicYear || toId(oldValue?.academic_year) || 1;
    const baseSemesterInYear = requestedSemesterInYear || toId(oldValue?.semester_in_year) || 1;
    const semesterNumber =
      requestedSemesterNumber ||
      (hasPlacementRequest
        ? (baseAcademicYear - 1) * 2 + baseSemesterInYear
        : toId(oldValue?.semester_number) || 1);
    const placement = coursePlacementFromSemester(semesterNumber);
    if (!departmentId || !courseCode || !courseTitle || !Number.isFinite(credit) || !courseType) {
      return send(res, 400, false, "All course fields are required.");
    }
    if (credit <= 0 || credit > 30) return send(res, 400, false, "Credit must be greater than 0.");
    if (!VALID_COURSE_TYPES.has(courseType)) return send(res, 400, false, "Course type must be theory or lab.");
    if (!placement) {
      return send(res, 400, false, "Semester must be 1-8, or Optional (semester 9).");
    }
    const { academicYear, semesterInYear } = placement;
    const department = await getOne(`SELECT department_id FROM departments WHERE department_id = ?`, [departmentId]);
    if (!department) return send(res, 400, false, "Department was not found.");

    if (linkedTheoryCourseId) {
      const linked = await getOne(
        `SELECT course_id, department_id, course_type FROM courses WHERE course_id = ?`,
        [linkedTheoryCourseId]
      );
      if (!linked || linked.course_type !== "theory" || Number(linked.department_id) !== departmentId) {
        return send(res, 400, false, "Linked course must be a theory course in the same department.");
      }
    }

    let recordId = courseId;
    if (courseId) {
      await pool.execute(
        `UPDATE courses
         SET department_id = ?, course_code = ?, course_title = ?, academic_year = ?,
             semester_in_year = ?, semester_number = ?, credit = ?, course_type = ?,
             linked_theory_course_id = ?
         WHERE course_id = ?`,
        [
          departmentId,
          courseCode,
          courseTitle,
          academicYear,
          semesterInYear,
          semesterNumber,
          credit,
          courseType,
          courseType === "lab" ? linkedTheoryCourseId : null,
          courseId
        ]
      );
      await audit(req, "update_course", "courses", courseId, oldValue, req.body);
    } else {
      const [result] = await pool.execute(
        `INSERT INTO courses
          (department_id, course_code, course_title, academic_year, semester_in_year,
           semester_number, credit, course_type, linked_theory_course_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          departmentId,
          courseCode,
          courseTitle,
          academicYear,
          semesterInYear,
          semesterNumber,
          credit,
          courseType,
          courseType === "lab" ? linkedTheoryCourseId : null
        ]
      );
      recordId = result.insertId;
      await audit(req, "create_course", "courses", recordId, null, req.body);
    }
    return send(res, 200, true, "Course saved successfully.", { course_id: recordId });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Delete Course, this backend removes the selected course.
export const deleteCourse = async (req, res) => {
  try {
    const courseId = toId(req.params.courseId);
    if (!courseId) return send(res, 400, false, "Valid course id is required.");
    const oldValue = await getOne(`SELECT * FROM courses WHERE course_id = ?`, [courseId]);
    if (!oldValue) return send(res, 404, false, "Course not found.");
    await pool.execute(`DELETE FROM courses WHERE course_id = ?`, [courseId]);
    await audit(req, "delete_course", "courses", courseId, oldValue, null);
    return send(res, 200, true, "Course deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// Assignment management section: load the admin-facing teacher/course/role assignment lists.
// When admin opens Assignment Management, this backend loads all saved assignments.
export const listAssignments = async (req, res) => {
  try {
    const [offerings] = await pool.execute(
      `SELECT co.*, c.course_code, c.course_title, c.course_type, c.credit,
              bs.semester, b.batch_name, b.session, u.name AS teacher_name
       FROM course_offerings co
       JOIN courses c ON c.course_id = co.course_id
       JOIN batch_semesters bs ON bs.batch_semester_id = co.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN teachers t ON t.teacher_id = co.course_teacher_id
       JOIN users u ON u.user_id = t.user_id
       ORDER BY co.created_at DESC`
    );

    const [tabulators] = await pool.execute(
      `SELECT tb.*, bs.semester, b.batch_name, b.session,
              u1.name AS tabulator_1_name, u2.name AS tabulator_2_name
       FROM tabulators tb
       JOIN batch_semesters bs ON bs.batch_semester_id = tb.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN teachers t1 ON t1.teacher_id = tb.tabulator_1_id
       JOIN users u1 ON u1.user_id = t1.user_id
       JOIN teachers t2 ON t2.teacher_id = tb.tabulator_2_id
       JOIN users u2 ON u2.user_id = t2.user_id
       ORDER BY tb.assigned_at DESC`
    );

    const [coordinators] = await pool.execute(
      `SELECT eca.*, bs.semester, b.batch_name, b.session, u.name AS coordinator_name
       FROM exam_coordinator_assignments eca
       JOIN batch_semesters bs ON bs.batch_semester_id = eca.batch_semester_id
       JOIN batches b ON b.batch_id = bs.batch_id
       JOIN teachers t ON t.teacher_id = eca.exam_coordinator_id
       JOIN users u ON u.user_id = t.user_id
       ORDER BY eca.assigned_at DESC`
    );

    const [chairmen] = await pool.execute(
      `SELECT ca.*, d.department_code, d.department_name, u.name AS chairman_name
       FROM chairman_assignments ca
       JOIN departments d ON d.department_id = ca.department_id
       JOIN teachers t ON t.teacher_id = ca.chairman_id
       JOIN users u ON u.user_id = t.user_id
       ORDER BY ca.assigned_at DESC`
    );

    return send(res, 200, true, "Assignments loaded.", {
      offerings,
      tabulators,
      coordinators,
      chairmen
    });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// Course offering section: assign a teacher to a semester course within the same department.
// When admin clicks Save Offering, this backend assigns a course teacher to a course offering.
export const saveCourseOffering = async (req, res) => {
  try {
    const batchSemesterId = toId(req.body.batch_semester_id);
    const courseId = toId(req.body.course_id);
    const courseTeacherId = toId(req.body.course_teacher_id);
    if (!batchSemesterId || !courseId || !courseTeacherId) {
      return send(res, 400, false, "Batch semester, course, and teacher are required.");
    }

    const course = await getOne(
      `SELECT c.course_id, c.department_id, c.semester_number
       FROM courses c
       WHERE c.course_id = ?`,
      [courseId]
    );
    const semester = await getOne(
      `SELECT bs.batch_semester_id, bs.semester_number, b.department_id
       FROM batch_semesters bs
       JOIN batches b ON b.batch_id = bs.batch_id
       WHERE bs.batch_semester_id = ?`,
      [batchSemesterId]
    );
    const teacher = await requireTeacher(courseTeacherId);
    if (!course || !semester || !teacher) {
      return send(res, 400, false, "Selected semester, course, or teacher was not found.");
    }
    if (Number(course.department_id) !== Number(semester.department_id)) {
      return send(res, 400, false, "Course department must match the batch department.");
    }
    if (
      Number(course.semester_number) === OPTIONAL_COURSE_SEMESTER ||
      Number(course.semester_number) !== Number(semester.semester_number)
    ) {
      return send(
        res,
        400,
        false,
        "Course must be mapped to this regular semester before assigning it."
      );
    }
    if (Number(teacher.department_id) !== Number(course.department_id)) {
      return send(res, 400, false, "Course teacher must belong to the course department.");
    }

    const [result] = await pool.execute(
      `INSERT INTO course_offerings (batch_semester_id, course_id, course_teacher_id, status)
       VALUES (?, ?, ?, 'running')
       ON DUPLICATE KEY UPDATE course_teacher_id = VALUES(course_teacher_id), status = 'running'`,
      [batchSemesterId, courseId, courseTeacherId]
    );

    const offering = await getOne(
      `SELECT offering_id FROM course_offerings WHERE batch_semester_id = ? AND course_id = ?`,
      [batchSemesterId, courseId]
    );

    await audit(
      req,
      "assign_course_teacher",
      "course_offerings",
      offering?.offering_id || result.insertId,
      null,
      req.body
    );

    return send(res, 200, true, "Course offering saved successfully.", offering);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Remove Offering, this backend deletes the course offering assignment.
export const deleteCourseOffering = async (req, res) => {
  try {
    const offeringId = toId(req.params.offeringId);
    if (!offeringId) return send(res, 400, false, "Valid offering id is required.");
    const oldValue = await getOne(`SELECT * FROM course_offerings WHERE offering_id = ?`, [offeringId]);
    if (!oldValue) return send(res, 404, false, "Course offering not found.");
    await pool.execute(`DELETE FROM course_offerings WHERE offering_id = ?`, [offeringId]);
    await audit(req, "delete_course_offering", "course_offerings", offeringId, oldValue, null);
    return send(res, 200, true, "Course offering deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// Enrollment section: bulk-create semester enrollments for every student in the batch.
// When admin clicks Auto Enroll, this backend enrolls batch students into semester offerings.
export const autoEnrollSemester = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const batchSemesterId = toId(req.body.batch_semester_id);
    if (!batchSemesterId) return send(res, 400, false, "Batch semester is required.");

    await connection.beginTransaction();
    const semester = await getOne(
      `SELECT bs.batch_id FROM batch_semesters bs WHERE bs.batch_semester_id = ?`,
      [batchSemesterId],
      connection
    );
    if (!semester) throw new Error("Batch semester was not found.");

    const [students] = await connection.execute(`SELECT student_id FROM students WHERE batch_id = ?`, [
      semester.batch_id
    ]);
    const [offerings] = await connection.execute(
      `SELECT offering_id FROM course_offerings WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );
    if (!offerings.length) throw new Error("Assign at least one course before auto enrollment.");

    let inserted = 0;
    for (const student of students) {
      for (const offering of offerings) {
        const [result] = await connection.execute(
          `INSERT IGNORE INTO enrollments (student_id, offering_id) VALUES (?, ?)`,
          [student.student_id, offering.offering_id]
        );
        inserted += result.affectedRows;
      }
    }

    await connection.commit();
    await audit(req, "auto_enroll_semester", "enrollments", batchSemesterId, null, {
      batch_semester_id: batchSemesterId,
      inserted
    });
    return send(res, 200, true, "Students enrolled into semester offerings.", { inserted });
  } catch (error) {
    await connection.rollback();
    return sendDbError(res, error);
  } finally {
    connection.release();
  }
};

// Tabulator section: assign the two teachers who will handle semester tabulation.
// When admin clicks Save Tabulators, this backend assigns the two tabulators for a semester.
export const saveTabulators = async (req, res) => {
  try {
    const batchSemesterId = toId(req.body.batch_semester_id);
    const tabulator1Id = toId(req.body.tabulator_1_id);
    const tabulator2Id = toId(req.body.tabulator_2_id);
    if (!batchSemesterId || !tabulator1Id || !tabulator2Id) {
      return send(res, 400, false, "Batch semester and two tabulators are required.");
    }
    if (tabulator1Id === tabulator2Id) {
      return send(res, 400, false, "Tabulator 1 and Tabulator 2 cannot be the same teacher.");
    }
    if (!(await requireTeacher(tabulator1Id)) || !(await requireTeacher(tabulator2Id))) {
      return send(res, 400, false, "Both tabulators must be active teacher accounts.");
    }

    await pool.execute(
      `INSERT INTO tabulators (batch_semester_id, tabulator_1_id, tabulator_2_id, assigned_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         tabulator_1_id = VALUES(tabulator_1_id),
         tabulator_2_id = VALUES(tabulator_2_id),
         assigned_by = VALUES(assigned_by),
         assigned_at = NOW()`,
      [batchSemesterId, tabulator1Id, tabulator2Id, req.session.user.user_id]
    );

    const tabulator = await getOne(`SELECT tabulator_id FROM tabulators WHERE batch_semester_id = ?`, [
      batchSemesterId
    ]);
    await audit(req, "assign_tabulators", "tabulators", tabulator.tabulator_id, null, req.body);
    return send(res, 200, true, "Tabulators assigned successfully.", tabulator);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Remove Tabulators, this backend deletes the tabulator assignment.
export const deleteTabulators = async (req, res) => {
  try {
    const tabulatorId = toId(req.params.tabulatorId);
    if (!tabulatorId) return send(res, 400, false, "Valid tabulator assignment id is required.");
    const oldValue = await getOne(`SELECT * FROM tabulators WHERE tabulator_id = ?`, [tabulatorId]);
    if (!oldValue) return send(res, 404, false, "Tabulator assignment not found.");
    await pool.execute(`DELETE FROM tabulators WHERE tabulator_id = ?`, [tabulatorId]);
    await audit(req, "delete_tabulators", "tabulators", tabulatorId, oldValue, null);
    return send(res, 200, true, "Tabulator assignment deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// Coordinator section: assign the exam coordinator responsible for the semester workflow.
// When admin clicks Save Coordinator, this backend assigns the exam coordinator for a semester.
export const saveCoordinator = async (req, res) => {
  try {
    const batchSemesterId = toId(req.body.batch_semester_id);
    const coordinatorId = toId(req.body.exam_coordinator_id);
    if (!batchSemesterId || !coordinatorId) {
      return send(res, 400, false, "Batch semester and coordinator are required.");
    }
    if (!(await requireTeacher(coordinatorId))) {
      return send(res, 400, false, "Coordinator must be an active teacher account.");
    }

    await pool.execute(
      `INSERT INTO exam_coordinator_assignments (batch_semester_id, exam_coordinator_id, assigned_by)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         exam_coordinator_id = VALUES(exam_coordinator_id),
         assigned_by = VALUES(assigned_by),
         assigned_at = NOW()`,
      [batchSemesterId, coordinatorId, req.session.user.user_id]
    );

    const assignment = await getOne(
      `SELECT coordinator_assignment_id FROM exam_coordinator_assignments WHERE batch_semester_id = ?`,
      [batchSemesterId]
    );
    await audit(req, "assign_exam_coordinator", "exam_coordinator_assignments", assignment.coordinator_assignment_id, null, req.body);
    return send(res, 200, true, "Exam coordinator assigned successfully.", assignment);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Remove Coordinator, this backend deletes the coordinator assignment.
export const deleteCoordinator = async (req, res) => {
  try {
    const coordinatorAssignmentId = toId(req.params.coordinatorAssignmentId);
    if (!coordinatorAssignmentId) return send(res, 400, false, "Valid coordinator assignment id is required.");
    const oldValue = await getOne(
      `SELECT * FROM exam_coordinator_assignments WHERE coordinator_assignment_id = ?`,
      [coordinatorAssignmentId]
    );
    if (!oldValue) return send(res, 404, false, "Coordinator assignment not found.");
    await pool.execute(
      `DELETE FROM exam_coordinator_assignments WHERE coordinator_assignment_id = ?`,
      [coordinatorAssignmentId]
    );
    await audit(req, "delete_exam_coordinator", "exam_coordinator_assignments", coordinatorAssignmentId, oldValue, null);
    return send(res, 200, true, "Coordinator assignment deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// Chairman section: activate the current department chairman assignment.
// When admin clicks Save Chairman, this backend activates the department chairman assignment.
export const saveChairman = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const departmentId = toId(req.body.department_id);
    const chairmanId = toId(req.body.chairman_id);
    if (!departmentId || !chairmanId) {
      return send(res, 400, false, "Department and chairman are required.");
    }
    const chairman = await requireTeacher(chairmanId, connection);
    if (!chairman) return send(res, 400, false, "Chairman must be an active teacher account.");
    if (Number(chairman.department_id) !== departmentId) {
      return send(res, 400, false, "Chairman must belong to the selected department.");
    }

    await connection.beginTransaction();
    await connection.execute(`UPDATE chairman_assignments SET is_active = FALSE WHERE department_id = ?`, [
      departmentId
    ]);
    const [result] = await connection.execute(
      `INSERT INTO chairman_assignments (department_id, chairman_id, assigned_by)
       VALUES (?, ?, ?)`,
      [departmentId, chairmanId, req.session.user.user_id]
    );
    await connection.commit();

    await audit(req, "assign_chairman", "chairman_assignments", result.insertId, null, req.body);
    return send(res, 200, true, "Chairman assigned successfully.", {
      chairman_assignment_id: result.insertId
    });
  } catch (error) {
    await connection.rollback();
    return sendDbError(res, error);
  } finally {
    connection.release();
  }
};

// When admin clicks Deactivate Chairman, this backend deactivates the chairman assignment.
export const deleteChairman = async (req, res) => {
  try {
    const chairmanAssignmentId = toId(req.params.chairmanAssignmentId);
    if (!chairmanAssignmentId) return send(res, 400, false, "Valid chairman assignment id is required.");
    const oldValue = await getOne(
      `SELECT * FROM chairman_assignments WHERE chairman_assignment_id = ?`,
      [chairmanAssignmentId]
    );
    if (!oldValue) return send(res, 404, false, "Chairman assignment not found.");
    await pool.execute(
      `UPDATE chairman_assignments SET is_active = FALSE WHERE chairman_assignment_id = ?`,
      [chairmanAssignmentId]
    );
    await audit(req, "deactivate_chairman", "chairman_assignments", chairmanAssignmentId, oldValue, {
      is_active: false
    });
    return send(res, 200, true, "Chairman assignment deactivated successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin opens Grading System, this backend loads all grade rules.
export const listGrading = async (req, res) => {
  try {
    const [rows] = await pool.execute(`SELECT * FROM grading_system ORDER BY min_mark DESC`);
    return send(res, 200, true, "Grading system loaded.", rows);
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Save Grade, this backend creates or updates a grade rule.
export const saveGrade = async (req, res) => {
  try {
    const gradeId = toId(req.body.grade_id || req.params.gradeId);
    const minMark = Number(req.body.min_mark);
    const maxMark = Number(req.body.max_mark);
    const letterGrade = cleanText(req.body.letter_grade).toUpperCase();
    const gradePoint = Number(req.body.grade_point);
    if (!Number.isFinite(minMark) || !Number.isFinite(maxMark) || !letterGrade || !Number.isFinite(gradePoint)) {
      return send(res, 400, false, "All grading fields are required.");
    }
    if (minMark < 0 || maxMark > 100 || minMark >= maxMark) {
      return send(res, 400, false, "Grade marks must be between 0 and 100, with minimum less than maximum.");
    }
    if (gradePoint < 0 || gradePoint > 4) {
      return send(res, 400, false, "Grade point must be between 0 and 4.");
    }

    let recordId = gradeId;
    if (gradeId) {
      const oldValue = await getOne(`SELECT * FROM grading_system WHERE grade_id = ?`, [gradeId]);
      if (!oldValue) return send(res, 404, false, "Grade not found.");
      await pool.execute(
        `UPDATE grading_system
         SET min_mark = ?, max_mark = ?, letter_grade = ?, grade_point = ?
         WHERE grade_id = ?`,
        [minMark, maxMark, letterGrade, gradePoint, gradeId]
      );
      await audit(req, "update_grade", "grading_system", gradeId, oldValue, req.body);
    } else {
      const [result] = await pool.execute(
        `INSERT INTO grading_system (min_mark, max_mark, letter_grade, grade_point)
         VALUES (?, ?, ?, ?)`,
        [minMark, maxMark, letterGrade, gradePoint]
      );
      recordId = result.insertId;
      await audit(req, "create_grade", "grading_system", recordId, null, req.body);
    }
    return send(res, 200, true, "Grade saved successfully.", { grade_id: recordId });
  } catch (error) {
    return sendDbError(res, error);
  }
};

// When admin clicks Delete Grade, this backend removes the selected grade rule.
export const deleteGrade = async (req, res) => {
  try {
    const gradeId = toId(req.params.gradeId);
    if (!gradeId) return send(res, 400, false, "Valid grade id is required.");
    const oldValue = await getOne(`SELECT * FROM grading_system WHERE grade_id = ?`, [gradeId]);
    if (!oldValue) return send(res, 404, false, "Grade not found.");
    await pool.execute(`DELETE FROM grading_system WHERE grade_id = ?`, [gradeId]);
    await audit(req, "delete_grade", "grading_system", gradeId, oldValue, null);
    return send(res, 200, true, "Grade deleted successfully.");
  } catch (error) {
    return sendDbError(res, error);
  }
};

// Audit section: expose recent admin-facing audit log entries for review.
// When admin opens Audit Log, this backend loads recent system audit entries.
export const listAuditLogs = async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT al.*, u.name, u.email, u.role
       FROM audit_log al
       JOIN users u ON u.user_id = al.user_id
       ORDER BY al.action_time DESC
       LIMIT 500`
    );
    const parsedRows = rows.map((row) => ({
      ...row,
      old_value: parseJson(row.old_value),
      new_value: parseJson(row.new_value)
    }));
    return send(res, 200, true, "Audit logs loaded.", parsedRows);
  } catch (error) {
    return sendDbError(res, error);
  }
};
