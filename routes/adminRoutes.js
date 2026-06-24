import express from "express";
import { requireAuth } from "../middlewares/authMiddleware.js";
import { requireRole } from "../middlewares/roleMiddleware.js";
import { listResultBatches, resultBatchDetails } from "../controllers/resultController.js";
import {
  adminDashboard,
  adminMeta,
  autoEnrollSemester,
  createUser,
  deleteBatch,
  deleteBatchSemester,
  deleteChairman,
  deleteCoordinator,
  deleteCourse,
  deleteCourseOffering,
  deleteDepartment,
  deleteGrade,
  deleteTabulators,
  deleteUser,
  listAssignments,
  listAuditLogs,
  listBatches,
  listCourses,
  listDepartments,
  listGrading,
  listUsers,
  saveBatch,
  saveBatchSemester,
  saveChairman,
  saveCoordinator,
  saveCourse,
  saveCourseOffering,
  saveDepartment,
  saveGrade,
  saveTabulators,
  updateUser
} from "../controllers/adminController.js";

const router = express.Router();

router.use(requireAuth, requireRole("admin"));

router.get("/dashboard", adminDashboard);
router.get("/meta", adminMeta);
router.get("/users", listUsers);
router.post("/users", createUser);
router.put("/users/:userId", updateUser);
router.delete("/users/:userId", deleteUser);

router.get("/departments", listDepartments);
router.post("/departments", saveDepartment);
router.put("/departments/:departmentId", saveDepartment);
router.delete("/departments/:departmentId", deleteDepartment);

router.get("/batches", listBatches);
router.post("/batches", saveBatch);
router.put("/batches/:batchId", saveBatch);
router.delete("/batches/:batchId", deleteBatch);
router.post("/semesters", saveBatchSemester);
router.put("/semesters/:batchSemesterId", saveBatchSemester);
router.delete("/semesters/:batchSemesterId", deleteBatchSemester);

router.get("/courses", listCourses);
router.post("/courses", saveCourse);
router.put("/courses/:courseId", saveCourse);
router.delete("/courses/:courseId", deleteCourse);

router.get("/assignments", listAssignments);
router.post("/offerings", saveCourseOffering);
router.delete("/offerings/:offeringId", deleteCourseOffering);
router.post("/enrollments/auto", autoEnrollSemester);
router.post("/tabulators", saveTabulators);
router.delete("/tabulators/:tabulatorId", deleteTabulators);
router.post("/coordinators", saveCoordinator);
router.delete("/coordinators/:coordinatorAssignmentId", deleteCoordinator);
router.post("/chairmen", saveChairman);
router.delete("/chairmen/:chairmanAssignmentId", deleteChairman);

router.get("/grading", listGrading);
router.post("/grading", saveGrade);
router.put("/grading/:gradeId", saveGrade);
router.delete("/grading/:gradeId", deleteGrade);

router.get("/audit-logs", listAuditLogs);
router.get("/results", listResultBatches);
router.get("/results/:resultBatchId", resultBatchDetails);

export default router;
