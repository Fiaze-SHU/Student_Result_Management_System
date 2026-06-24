import express from "express";
import { getSession, login, logout } from "../controllers/authController.js";
import { requireAuth } from "../middlewares/authMiddleware.js";

const router = express.Router();

router.post("/login", login);
router.get("/logout", requireAuth, logout);
router.get("/session", requireAuth, getSession);

export default router;
