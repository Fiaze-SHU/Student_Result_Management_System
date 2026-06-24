import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import {
  listResultBatches,
  resultBatchDetails
} from "../controllers/resultController.js";

const router = express.Router();

router.use(requireAuth, requireRole("admin", "teacher"));

router.get("/batches", listResultBatches);
router.get("/batches/:resultBatchId", resultBatchDetails);

export default router;
