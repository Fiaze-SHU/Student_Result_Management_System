import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import {
  createUnlockRequest,
  myUnlockRequests
} from "../controllers/marksController.js";

const router = express.Router();

router.use(requireAuth);
router.post("/unlock-requests", createUnlockRequest);
router.get("/unlock-requests", myUnlockRequests);

export default router;
