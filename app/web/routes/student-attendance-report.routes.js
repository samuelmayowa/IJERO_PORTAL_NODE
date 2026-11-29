// app/web/routes/student-attendance-report.routes.js
import { Router } from 'express';
import {
  listPage,
  fetchData,
  exportCsv,
  exportXlsx,
  exportPdf,
} from '../controllers/studentAttendanceReport.controller.js';
import { page as courseAttendancePage, createSession, save as saveCourseAttendance } from '../controllers/courseAttendance.controller.js';

const router = Router();

router.get('/staff/student-attendance/course', courseAttendancePage);
router.post('/staff/student-attendance/course/session', createSession);
router.post('/staff/student-attendance/course/save', saveCourseAttendance);

// Page
router.get('/staff/student-attendance/report', listPage);

// Data (AJAX)
router.get('/staff/student-attendance/report/data', fetchData);

// Exports (respect current filters via querystring)
router.get('/staff/student-attendance/report/export.csv', exportCsv);
router.get('/staff/student-attendance/report/export.xlsx', exportXlsx);
router.get('/staff/student-attendance/report/export.pdf', exportPdf);

export default router;
