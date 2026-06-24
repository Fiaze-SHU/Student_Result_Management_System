import express from "express";
import session from "express-session";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

import authRoutes from "./routes/authRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import teacherRoutes from "./routes/teacherRoutes.js";
import studentRoutes from "./routes/studentRoutes.js";
import marksRoutes from "./routes/marksRoutes.js";
import tabulatorRoutes from "./routes/tabulatorRoutes.js";
import coordinatorRoutes from "./routes/coordinatorRoutes.js";
import chairmanRoutes from "./routes/chairmanRoutes.js";
import resultRoutes from "./routes/resultRoutes.js";
import { getSession } from "./controllers/authController.js";
import { requireAuth } from "./middlewares/authMiddleware.js";

dotenv.config();

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && "body" in err) {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON request body.",
      data: null
    });
  }
  return next(err);
});

app.use(
  session({
    name: "srms.sid",
    secret: process.env.SESSION_SECRET || "student_result_secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 1000 * 60 * 60 * 8
    }
  })
);

app.use(express.static(path.join(__dirname, "public")));
app.use(express.static(path.join(__dirname, "views")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "common", "login.html"));
});

app.use("/auth", authRoutes);
app.use("/api/auth", authRoutes);
app.get("/api/session", requireAuth, getSession);
app.use("/api/admin", adminRoutes);
app.use("/api/teacher", teacherRoutes);
app.use("/api/student", studentRoutes);
app.use("/api/marks", marksRoutes);
app.use("/api/tabulator", tabulatorRoutes);
app.use("/api/coordinator", coordinatorRoutes);
app.use("/api/chairman", chairmanRoutes);
app.use("/api/results", resultRoutes);

app.use((req, res) => {
  if (req.path.startsWith("/api") || req.path.startsWith("/auth")) {
    return res.status(404).json({
      success: false,
      message: "Route not found.",
      data: null
    });
  }
  return res.status(404).sendFile(path.join(__dirname, "views", "common", "login.html"));
});

app.listen(PORT, () => {
  console.log(`Student Result Management System running on http://localhost:${PORT}`);
});
