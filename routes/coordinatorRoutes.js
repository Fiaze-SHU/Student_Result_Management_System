import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import {
  coordinatorAssignments,
  coordinatorOverview,
  coordinatorPublishedResultOptions,
  coordinatorPublishedResults,
  createRecheck,
  decideRetakeRequest,
  decideThirdRequest,
  decideUnlockRequest,
  generateResult,
  issueClassCompleteNotice,
  listRetakeForChairman,
  listRetakeRequests,
  publishResult,
  sendRetakeToChairman,
  sendToChairman,
  setDeadline,
  unlockRequests,
  verifyRetakeResult,
  verifyTabulation
} from "../controllers/coordinatorController.js";

const router = express.Router();

router.use(requireAuth, requireRole("teacher"));

router.get("/assignments", coordinatorAssignments);
router.get("/published-result-options", coordinatorPublishedResultOptions);
router.get("/published-results", coordinatorPublishedResults);
router.get("/semesters/:batchSemesterId", coordinatorOverview);
router.post("/semesters/:batchSemesterId/class-completed", issueClassCompleteNotice);
router.post("/semesters/:batchSemesterId/class-complete-notice", issueClassCompleteNotice);
router.post("/offerings/:offeringId/deadline", setDeadline);
router.post("/third-requests/:requestId/decision", decideThirdRequest);
router.get("/unlock-requests", unlockRequests);
router.post("/unlock-requests/:unlockRequestId/decision", decideUnlockRequest);
router.post("/semesters/:batchSemesterId/recheck", createRecheck);
router.post("/semesters/:batchSemesterId/verify-tabulation", verifyTabulation);
router.post("/semesters/:batchSemesterId/generate-result", generateResult);
router.post("/result-batches/:resultBatchId/send-to-chairman", sendToChairman);
router.post("/result-batches/:resultBatchId/publish", publishResult);

// Retake & Improvement Workflow
router.get("/retake-requests", listRetakeRequests);
router.post("/retake-requests/:requestId/decision", decideRetakeRequest);
router.get("/retake-chairman", listRetakeForChairman);
router.post("/retake-requests/:requestId/send-chairman", sendRetakeToChairman);
router.post("/retake-requests/:requestId/verify-publish", verifyRetakeResult);

export default router;
