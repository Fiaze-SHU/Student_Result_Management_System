import { round2 } from "./gradeService.js";

export const thirdExaminerThreshold = (courseType) => (courseType === "lab" ? 9 : 12);

export const checkThirdExaminerRequired = (courseType, firstMark, secondMark) => {
  if (firstMark === null || firstMark === undefined || secondMark === null || secondMark === undefined) {
    return {
      required: false,
      differenceValue: null,
      differencePercentage: null,
      threshold: thirdExaminerThreshold(courseType)
    };
  }

  const differenceValue = round2(Math.abs(Number(firstMark) - Number(secondMark)));
  const max = courseType === "lab" ? 45 : 60;
  const differencePercentage = round2((differenceValue / max) * 100);
  const threshold = thirdExaminerThreshold(courseType);

  return {
    required: differenceValue >= threshold,
    differenceValue,
    differencePercentage,
    threshold
  };
};

export const calculateFinalExamMark = (firstMark, secondMark, thirdMark = null) => {
  const first = Number(firstMark);
  const second = Number(secondMark);

  if (thirdMark === null || thirdMark === undefined || thirdMark === "") {
    return round2((first + second) / 2);
  }

  const third = Number(thirdMark);
  const closest = Math.abs(third - first) <= Math.abs(third - second) ? first : second;
  return round2((third + closest) / 2);
};
