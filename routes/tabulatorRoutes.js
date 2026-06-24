import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import {
  createTabulatorUnlockRequest,
  myTabulatorUnlockRequests
} from "../controllers/teacherController.js";
import {
  requestThirdExaminer,
  retakeWork,
  saveFirstMarkAfterDeadline,
  saveRetakeFirstMark,
  saveRetakeSecondMark,
  saveSecondExaminerMark,
  saveThirdExaminerMark,
  semesterWork,
  submitRetakeMark,
  submitTabulation,
  tabulatorAssignments
} from "../controllers/tabulatorController.js";

const router = express.Router();

router.use(requireAuth, requireRole("teacher"));

router.get("/assignments", tabulatorAssignments);
router.get("/semesters/:batchSemesterId", semesterWork);
router.post("/offerings/:offeringId/first-after-deadline", saveFirstMarkAfterDeadline);
router.post("/offerings/:offeringId/second-marks", saveSecondExaminerMark);
router.post("/offerings/:offeringId/third-marks", saveThirdExaminerMark);
router.post("/offerings/:offeringId/third-examiner-request", requestThirdExaminer);
router.post("/semesters/:batchSemesterId/submit", submitTabulation);
router.post("/unlock-requests", createTabulatorUnlockRequest);
router.get("/unlock-requests", myTabulatorUnlockRequests);

// Retake & Improvement Workflow
router.get("/retake-work", retakeWork);
router.post("/retake-requests/:requestId/first-mark", saveRetakeFirstMark);
router.post("/retake-requests/:requestId/second-mark", saveRetakeSecondMark);
router.post("/retake-requests/:requestId/submit", submitRetakeMark);

export default router;
