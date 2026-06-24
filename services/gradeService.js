import pool from "../config/db.js";

export const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

export const getCourseMaxFinal = (courseType) => (courseType === "lab" ? 45 : 60);

export const getOverallMax = (courseType) => (courseType === "lab" ? 55 : 40);

const isBlank = (value) => value === undefined || value === null || value === "";

export const calculateOverallAssessment = (courseType, marks = {}) => {
  const attendance = Number(marks.attendance_mark || marks.attendance || 0);
  if (courseType === "lab") {
    return round2(attendance + Number(marks.continuous_lab_performance_mark || 0));
  }
  return round2(attendance + Number(marks.ct_mark || 0) + Number(marks.mid_mark || 0));
};

export const calculateTotalMark = (overallAssessment, finalExamMark) => {
  return round2(Number(overallAssessment || 0) + Number(finalExamMark || 0));
};

export const getGrade = async (totalMarks) => {
  const gradeMark = Math.floor(Number(totalMarks || 0));
  const [rows] = await pool.execute(
    `SELECT letter_grade, grade_point
     FROM grading_system
     WHERE ? >= min_mark
       AND ? <= max_mark
     ORDER BY min_mark DESC
     LIMIT 1`,
    [gradeMark, gradeMark]
  );

  return rows[0] || { letter_grade: "F", grade_point: 0 };
};

export const validateComponentMarks = (courseType, marks = {}) => {
  if (isBlank(marks.attendance_mark)) return "Attendance mark is required.";
  if (courseType === "lab" && isBlank(marks.continuous_lab_performance_mark)) {
    return "Continuous lab performance mark is required.";
  }
  if (courseType !== "lab" && (isBlank(marks.ct_mark) || isBlank(marks.mid_mark))) {
    return "CT and mid marks are required for theory courses.";
  }

  const attendance = Number(marks.attendance_mark ?? 0);
  const ct = Number(marks.ct_mark ?? 0);
  const mid = Number(marks.mid_mark ?? 0);
  const lab = Number(marks.continuous_lab_performance_mark ?? 0);

  if (attendance < 0 || attendance > 10) return "Attendance must be between 0 and 10.";
  if (courseType === "lab") {
    if (lab < 0 || lab > 45) return "Continuous lab performance must be between 0 and 45.";
    return null;
  }

  if (ct < 0 || ct > 10) return "CT mark must be between 0 and 10.";
  if (mid < 0 || mid > 20) return "Mid mark must be between 0 and 20.";
  return null;
};

export const validateFinalMark = (courseType, mark) => {
  if (isBlank(mark)) return "Final exam mark is required.";
  const numeric = Number(mark);
  const max = getCourseMaxFinal(courseType);
  if (Number.isNaN(numeric) || numeric < 0 || numeric > max) {
    return `Final exam mark must be between 0 and ${max}.`;
  }
  return null;
};
