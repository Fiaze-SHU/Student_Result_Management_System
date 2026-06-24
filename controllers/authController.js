import bcrypt from "bcryptjs";
import pool from "../config/db.js";
import { logAudit } from "../services/auditService.js";

const send = (res, status, success, message, data = null) => {
  return res.status(status).json({
    success,
    message: message || (success ? "" : "Unexpected server error."),
    data
  });
};

const errorMessage = (error) => {
  if (error?.code === "ECONNREFUSED") {
    return "Database connection failed. Check that MySQL is running and DB_HOST/DB_PORT are correct.";
  }
  return error.message || "Unexpected server error.";
};

const verifyPassword = async (inputPassword, storedPassword) => {
  if (!storedPassword) return false;
  if (storedPassword.startsWith("$2")) {
    return bcrypt.compare(inputPassword, storedPassword);
  }
  return false;
};

const regenerateSession = (req) => {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
};

// When a user submits the login form, this backend verifies credentials and starts the session.
export const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return send(res, 400, false, "Email and password are required.");
    }

    const [rows] = await pool.execute(
      `SELECT user_id, name, email, mobile, password, role, is_active
       FROM users
       WHERE email = ?
       LIMIT 1`,
      [email]
    );

    const user = rows[0];
    if (!user || !user.is_active) {
      return send(res, 401, false, "Invalid email or password.");
    }

    const valid = await verifyPassword(password, user.password);
    if (!valid) {
      return send(res, 401, false, "Invalid email or password.");
    }

    await regenerateSession(req);
    req.session.user = {
      user_id: user.user_id,
      name: user.name,
      email: user.email,
      role: user.role
    };

    await logAudit({
      userId: user.user_id,
      actionType: "login",
      tableName: "users",
      recordId: user.user_id,
      newValue: { email: user.email, role: user.role }
    });

    const redirect =
      user.role === "admin"
        ? "/common/admin-dashboard.html"
        : user.role === "student"
          ? "/common/student-dashboard.html"
          : "/common/teacher-dashboard.html";

    return send(res, 200, true, "Login successful.", {
      user: req.session.user,
      redirect
    });
  } catch (error) {
    return send(res, 500, false, errorMessage(error));
  }
};

// When a user clicks logout, this backend destroys the session and clears login cookies.

export const logout = async (req, res) => {
  const user = req.session?.user;
  req.session.destroy(() => {
    res.clearCookie("srms.sid");
    res.clearCookie("connect.sid");
    return send(res, 200, true, "Logged out successfully.", { user });
  });
};

// When any dashboard loads, this backend confirms the current logged-in user session.
export const getSession = async (req, res) => {
  if (!req.session?.user) {
    return send(res, 401, false, "No active session.");
  }
  return send(res, 200, true, "Session loaded.", req.session.user);
};
