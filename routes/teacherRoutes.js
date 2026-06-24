import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import {
  assignedCourses,
  createCourseTeacherUnlockRequest,
  myCourseTeacherUnlockRequests,
  offeringStudents,
  responsibilities,
  saveComponentMarks,
  saveFirstExaminerMarks,
  submitComponentMarks,
  submitFirstExaminerMarks
} from "../controllers/teacherController.js";

const router = express.Router();

router.use(requireAuth, requireRole("teacher"));

router.get("/responsibilities", responsibilities);
router.get("/courses", assignedCourses);
router.get("/offerings/:offeringId/students", offeringStudents);
router.post("/offerings/:offeringId/component-marks", saveComponentMarks);
router.post("/offerings/:offeringId/component-marks/submit", submitComponentMarks);
router.post("/offerings/:offeringId/final-marks", saveFirstExaminerMarks);
router.post("/offerings/:offeringId/final-marks/submit", submitFirstExaminerMarks);
router.post("/unlock-requests", createCourseTeacherUnlockRequest);
router.get("/unlock-requests", myCourseTeacherUnlockRequests);

export default router;
