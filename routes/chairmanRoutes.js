import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import {
  chairmanAssignments,
  chairmanPublishedResultOptions,
  chairmanPublishedResults,
  chairmanResults,
  chairmanRetakeRequests,
  decideResultPublication,
  decideRetakeResult
} from "../controllers/chairmanController.js";

const router = express.Router();

router.use(requireAuth, requireRole("teacher"));

router.get("/assignments", chairmanAssignments);
router.get("/published-result-options", chairmanPublishedResultOptions);
router.get("/published-results", chairmanPublishedResults);
router.get("/results", chairmanResults);
router.post("/results/:resultBatchId/decision", decideResultPublication);

// Retake & Improvement Workflow
router.get("/retake-requests", chairmanRetakeRequests);
router.post("/retake-requests/:requestId/decision", decideRetakeResult);

export default router;
