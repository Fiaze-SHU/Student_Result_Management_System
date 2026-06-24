import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import {
  studentDashboard,
  studentNotices,
  studentPrintableResult,
  studentProfile,
  requestCourseRegistration,
  studentRegistrationOptions,
  studentSemesterResults,
  studentSemesters,
  studentSubjects
} from "../controllers/studentController.js";

const router = express.Router();

router.use(requireAuth, requireRole("student"));

router.get("/dashboard", studentDashboard);
router.get("/profile", studentProfile);
router.get("/semesters", studentSemesters);
router.get("/subjects", studentSubjects);
router.get("/registration-options", studentRegistrationOptions);
router.post("/course-registration-requests", requestCourseRegistration);
router.get("/semester/:batchSemesterId/results", studentSemesterResults);
router.get("/semester/:batchSemesterId/print", studentPrintableResult);
router.get("/notices", studentNotices);

export default router;
