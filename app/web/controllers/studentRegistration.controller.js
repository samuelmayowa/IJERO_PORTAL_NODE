// app/web/controllers/studentRegistration.controller.js

import crypto from 'crypto';
import pool from '../../core/db.js';
import { getStudentFeeBalance } from '../../services/studentFeeBalanceService.js';

const MAX_UNITS_PER_SEMESTER = 35;
const SCHOOL_FEE_PATTERN = /school fee|school fees|student school fee|tuition fee/i;

function money(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

async function getCourseRegistrationPaymentGate(student, sessionId, semester) {
  const [[session]] = await pool.query(
    'SELECT id,name FROM sessions WHERE id=? LIMIT 1',
    [Number(sessionId)],
  );
  if (!session) return { configured: false, eligible: false, reason: 'SESSION_NOT_FOUND' };

  const balance = await getStudentFeeBalance({
    studentId: student.id,
    publicUser: student,
    currentSessionId: session.id,
    currentSessionName: session.name,
    semesterKey: semester,
  });
  const schoolFeeRows = (balance.paymentSummaryRows || []).filter((row) =>
    !row.is_late_payment_charge && SCHOOL_FEE_PATTERN.test(`${row.name || ''} ${row.purpose || ''}`),
  );
  const totalSchoolFee = money(schoolFeeRows.reduce((sum, row) => sum + money(row.amount), 0));
  const totalPaid = money(schoolFeeRows.reduce((sum, row) => sum + money(row.paid), 0));
  const requiredPercent = String(semester).toUpperCase() === 'FIRST' ? 0.6 : 1;
  const requiredAmount = money(Math.ceil(totalSchoolFee * requiredPercent * 100) / 100);
  const primarySchoolFee = schoolFeeRows.length === 1 ? schoolFeeRows[0] : null;

  return {
    configured: totalSchoolFee > 0,
    eligible: totalSchoolFee > 0 && totalPaid >= requiredAmount,
    sessionName: session.name,
    semester: String(semester).toUpperCase(),
    totalSchoolFee,
    totalPaid,
    requiredPercent,
    requiredAmount,
    shortfall: money(Math.max(requiredAmount - totalPaid, 0)),
    paymentTypeId: Number(primarySchoolFee?.payment_type_id || 0) || null,
  };
}

function paymentGateError(res, gate) {
  if (!gate.configured) {
    return res.status(409).json({
      ok: false,
      code: 'SCHOOL_FEE_NOT_CONFIGURED',
      message: 'The applicable school fee has not been configured for this session. Please contact Bursary.',
      paymentRequirement: gate,
    });
  }
  const percent = Math.round(gate.requiredPercent * 100);
  return res.status(402).json({
    ok: false,
    code: 'SCHOOL_FEE_PAYMENT_REQUIRED',
    message: `You must pay at least ${percent}% of your total school fee before registering courses for this semester.`,
    paymentRequirement: gate,
  });
}

/**
 * Helper: current logged-in student (public_users row)
 */
async function getCurrentStudent(req) {
  const publicUserId = req.session?.publicUser?.id;
  if (!publicUserId) return null;

  const [rows] = await pool.query(
    'SELECT * FROM public_users WHERE id = ? LIMIT 1',
    [publicUserId],
  );
  return rows[0] || null;
}

/**
 * Helper: list sessions (or academic sessions).
 */
async function getSessions() {
  const [rows] = await pool.query(
    'SELECT id, name, is_current FROM sessions ORDER BY id DESC',
  );
  return rows;
}

/**
 * Helper: get summary of registrations for student/session/semester
 */
async function getRegistrationSummary(studentId, sessionId, semester) {
  const [rows] = await pool.query(
    `
    SELECT
      r.id,
      c.id           AS course_id,
      c.code         AS course_code,
      c.title        AS course_title,
      c.unit         AS course_unit,
      c.level        AS course_level,
      c.semester     AS course_semester,
      r.reg_type,
      r.status
    FROM student_course_regs r
    JOIN courses c ON c.id = r.course_id
    WHERE
      r.student_id = ?
      AND r.session_id = ?
      AND r.semester = ?
    ORDER BY c.code
    `,
    [studentId, sessionId, semester],
  );

  const totalUnits = rows.reduce((sum, row) => sum + (row.course_unit || 0), 0);
  const totalCourses = rows.length;
  const isLocked = rows.some((row) => row.status === 'SUBMITTED');

  return { rows, totalUnits, totalCourses, isLocked };
}

/**
 * Fetch extended student profile details for printing.
 * Data source: student_profiles joined to schools/departments/programmes.
 */
// ---------------------------------------------------------------------
// Load student's profile (with school / department / programme names)
// ---------------------------------------------------------------------
async function getStudentProfile(userId) {
  try {
    const [rows] = await pool.query(
      `
      SELECT
        sp.*,
        sc.name AS school_name,
        d.name AS department_name,
        p.name AS programme_name
      FROM student_profiles sp
      LEFT JOIN schools sc
        ON sc.id = sp.school_id
      LEFT JOIN departments d
        ON d.id = sp.department_id
      LEFT JOIN programmes p
        ON p.id = sp.programme_id
      WHERE sp.user_id = ?
      ORDER BY sp.id DESC
      LIMIT 1
      `,
      [userId]
    );

    return rows[0] || null;
  } catch (err) {
    console.error('getStudentProfile error:', err);
    return null;
  }
}

function normalizeAcademicLevel(value) {
  const level = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (['100', '100L', 'ND1', 'NDI'].includes(level)) return 'ND1';
  if (['200', '200L', 'ND2', 'NDII'].includes(level)) return 'ND2';
  if (['300', '300L', 'HND1', 'HNDI'].includes(level)) return 'HND1';
  if (['400', '400L', 'HND2', 'HNDII'].includes(level)) return 'HND2';
  return level;
}

async function getStudentCourseContext(student) {
  const [rows] = await pool.query(
    `SELECT sp.school_id,sp.department_id,sp.programme_id,sp.level,
            si.school import_school,si.department import_department,
            si.programme import_programme,
            COALESCE(NULLIF(si.student_level,''),si.level) import_level
       FROM public_users pu
       LEFT JOIN student_profiles sp ON sp.user_id=pu.id
       LEFT JOIN student_imports si ON si.id=COALESCE(
         (SELECT MAX(sm.id) FROM student_imports sm WHERE sm.matric_number=pu.matric_number),
         (SELECT MAX(se.id) FROM student_imports se WHERE LOWER(se.student_email)=LOWER(pu.username))
       )
      WHERE pu.id=? LIMIT 1`,
    [student.id],
  );
  const row = rows[0] || {};
  let schoolId = Number(row.school_id || 0) || null;
  let departmentId = Number(row.department_id || 0) || null;
  let programmeId = Number(row.programme_id || 0) || null;

  if (!programmeId && row.import_programme) {
    const [programmes] = await pool.query(
      `SELECT p.id,p.school_id,p.department_id FROM programmes p
        LEFT JOIN departments d ON d.id=p.department_id
        LEFT JOIN schools s ON s.id=p.school_id
       WHERE LOWER(TRIM(p.name))=LOWER(TRIM(?))
         AND (?='' OR LOWER(TRIM(d.name))=LOWER(TRIM(?)))
         AND (?='' OR LOWER(TRIM(s.name))=LOWER(TRIM(?)))
       LIMIT 1`,
      [row.import_programme, row.import_department || '', row.import_department || '',
        row.import_school || '', row.import_school || ''],
    );
    if (programmes[0]) {
      programmeId = Number(programmes[0].id) || null;
      departmentId ||= Number(programmes[0].department_id) || null;
      schoolId ||= Number(programmes[0].school_id) || null;
    }
  }

  return {
    schoolId,
    departmentId,
    programmeId,
    level: normalizeAcademicLevel(row.level || row.import_level),
  };
}


/**
 * GET /student/registration
 * Main course registration page
 */
export async function showCourseRegistrationPage(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) {
      req.flash('error', 'You must be logged in as a student to register courses.');
      return res.redirect('/login');
    }

    const sessions = await getSessions();
    const defaultSession =
      sessions.find((s) => s.is_current === 'YES' || s.is_current === 1) ||
      sessions[0] ||
      null;

    const semesters = [
      { value: 'FIRST', label: 'First Semester' },
      { value: 'SECOND', label: 'Second Semester' },
    ];

    // profile gating removed – everyone can register
    const profileStatus = 'IGNORED';
    const profileComplete = true;

    return res.render('student/registration', {
      title: 'Course Registration',
      student,
      sessions,
      semesters,
      defaultSessionId: defaultSession ? defaultSession.id : null,
      profileStatus,
      profileComplete,
      csrfToken: req.csrfToken(),
    });
  } catch (err) {
    console.error('showCourseRegistrationPage error:', err);
    req.flash('error', 'Could not load course registration page.');
    return res.redirect('/student/dashboard');
  }
}

/**
 * GET /student/registration/api/course?code=...&semester=...
 */
export async function apiFindCourseByCode(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) {
      return res.status(401).json({ ok: false, message: 'Not authenticated.' });
    }

    const codeRaw = (req.query.code || '').trim();
    const semester = (req.query.semester || '').trim().toUpperCase();

    if (!codeRaw || !semester) {
      return res
        .status(400)
        .json({ ok: false, message: 'Course code and semester are required.' });
    }

    const code = codeRaw.toUpperCase();

    const [rows] = await pool.query(
      `
      SELECT
        c.id,
        c.code,
        c.title,
        c.unit,
        c.level,
        c.semester,
        COALESCE(st.full_name, 'Not Assigned') AS lecturer
      FROM courses c
      LEFT JOIN course_assignments ca
        ON ca.course_id = c.id
      LEFT JOIN staff st
        ON st.id = ca.staff_id
      WHERE c.code = ?
      LIMIT 1
      `,
      [code],
    );

    if (!rows.length) {
      return res.json({
        ok: false,
        message: `No course found with code ${code}.`,
      });
    }

    const course = rows[0];

    if (course.semester !== semester) {
      return res.json({
        ok: false,
        message: `This course belongs to ${course.semester.toLowerCase()} semester.`,
      });
    }

    return res.json({
      ok: true,
      course: {
        id: course.id,
        code: course.code,
        title: course.title,
        unit: course.unit,
        level: course.level,
        semester: course.semester,
        lecturer: course.lecturer,
      },
    });
  } catch (err) {
    console.error('apiFindCourseByCode error:', err);
    return res
      .status(500)
      .json({ ok: false, message: 'Error looking up course.' });
  }
}

/**
 * GET /student/registration/api/applicable?sessionId=...&semester=...
 * Courses configured for the student's programme/department/school and level.
 */
export async function apiListApplicableCourses(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) return res.status(401).json({ ok: false, message: 'Not authenticated.' });

    const sessionId = Number(req.query.sessionId || 0);
    const semester = String(req.query.semester || '').trim().toUpperCase();
    if (!sessionId || !['FIRST', 'SECOND'].includes(semester)) {
      return res.status(400).json({ ok: false, message: 'A valid session and semester are required.' });
    }
    const [[session]] = await pool.query('SELECT id FROM sessions WHERE id=? LIMIT 1', [sessionId]);
    if (!session) return res.status(404).json({ ok: false, message: 'Academic session not found.' });

    const context = await getStudentCourseContext(student);
    if (!context.level) {
      return res.json({ ok: true, items: [], isLocked: false,
        message: 'Your current academic level is not configured. Please contact Registry.' });
    }

    // A student's profile holds only their current level. When they revisit an
    // earlier session, use the level recorded by that session's registered
    // courses so the historical courses can be identified correctly.
    const [[historicalRegistration]] = await pool.query(
      `SELECT c.level,COUNT(*) registration_count
         FROM student_course_regs scr
         JOIN courses c ON c.id=scr.course_id
        WHERE scr.student_id=? AND scr.session_id=?
          AND UPPER(TRIM(scr.semester))=?
          AND NULLIF(TRIM(c.level),'') IS NOT NULL
        GROUP BY UPPER(REPLACE(TRIM(c.level),' ','')),c.level
        ORDER BY registration_count DESC,MAX(scr.id) DESC
        LIMIT 1`,
      [student.id, sessionId, semester],
    );
    const applicableLevel = normalizeAcademicLevel(historicalRegistration?.level) || context.level;

    const scope = [];
    const scopeParams = [];
    if (context.programmeId) {
      scope.push('c.programme_id=?');
      scopeParams.push(context.programmeId);
    }
    if (context.departmentId) {
      scope.push('(c.programme_id IS NULL AND c.department_id=?)');
      scopeParams.push(context.departmentId);
    }
    if (context.schoolId) {
      scope.push('(c.programme_id IS NULL AND c.department_id IS NULL AND c.school_id=?)');
      scopeParams.push(context.schoolId);
    }
    scope.push('(c.programme_id IS NULL AND c.department_id IS NULL AND c.school_id IS NULL)');

    const [courses] = await pool.query(
      `SELECT c.id,c.code,c.title,COALESCE(NULLIF(c.unit,0),c.units,0) unit,
              c.level,c.semester,
              COALESCE(st.full_name,'Not Assigned') lecturer,
              r.registration_id,r.registration_status,r.reg_type
         FROM courses c
         LEFT JOIN (
           SELECT UPPER(TRIM(rc.code)) course_code,
                  MAX(scr.id) registration_id,
                  CASE
                    WHEN SUM(UPPER(TRIM(scr.status))='SUBMITTED') > 0 THEN 'SUBMITTED'
                    ELSE 'DRAFT'
                  END registration_status,
                  MAX(scr.reg_type) reg_type
             FROM student_course_regs scr
             JOIN courses rc ON rc.id=scr.course_id
            WHERE scr.student_id=? AND scr.session_id=?
              AND UPPER(TRIM(scr.semester))=?
            GROUP BY UPPER(TRIM(rc.code))
         ) r ON r.course_code=UPPER(TRIM(c.code))
         LEFT JOIN course_assignments ca
           ON ca.id=(SELECT MAX(ca2.id) FROM course_assignments ca2
                      WHERE ca2.course_id=c.id AND ca2.session_id=? AND ca2.semester=?)
         LEFT JOIN staff st ON st.id=ca.staff_id
        WHERE c.status='ACTIVE' AND c.semester=?
          AND UPPER(REPLACE(TRIM(c.level),' ',''))=?
          AND (${scope.join(' OR ')})
        ORDER BY c.code`,
      [student.id, sessionId, semester, sessionId, semester, semester, applicableLevel, ...scopeParams],
    );
    const summary = await getRegistrationSummary(student.id, sessionId, semester);
    return res.json({
      ok: true,
      items: courses,
      isLocked: summary.isLocked,
      context: { ...context, level: applicableLevel },
    });
  } catch (err) {
    console.error('apiListApplicableCourses error:', err);
    return res.status(500).json({ ok: false, message: 'Error loading applicable courses.' });
  }
}

/**
 * GET /student/registration/api/list?sessionId=...&semester=...
 */
export async function apiListRegistrations(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) {
      return res.status(401).json({ ok: false, message: 'Not authenticated.' });
    }

    const { sessionId, semester } = req.query;
    if (!sessionId || !semester) {
      return res
        .status(400)
        .json({ ok: false, message: 'Session and semester are required.' });
    }

    const { rows, totalUnits, totalCourses, isLocked } =
      await getRegistrationSummary(student.id, Number(sessionId), semester);

    return res.json({
      ok: true,
      items: rows,
      totalUnits,
      totalCourses,
      isLocked,
    });
  } catch (err) {
    console.error('apiListRegistrations error:', err);
    return res
      .status(500)
      .json({ ok: false, message: 'Error loading registrations.' });
  }
}

/**
 * POST /student/registration/api/add
 * Body: { sessionId, semester, courseCode, regType }
 */
export async function apiAddCourse(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) {
      return res.status(401).json({ ok: false, message: 'Not authenticated.' });
    }

    const { sessionId, semester, courseId, courseCode, regType } = req.body;
    if (!sessionId || !semester || (!courseId && !courseCode) || !regType) {
      return res
        .status(400)
        .json({ ok: false, message: 'All fields are required to add a course.' });
    }

    const paymentGate = await getCourseRegistrationPaymentGate(
      student,
      Number(sessionId),
      semester,
    );
    if (!paymentGate.eligible) return paymentGateError(res, paymentGate);

    const numericCourseId = Number(courseId || 0);
    const trimmedCode = String(courseCode || '').trim().toUpperCase();
    const regTypeNormalized = (() => {
      const validTypes = ['MAIN', 'ELECTIVE', 'CARRYOVER'];
      const upper = regType.toUpperCase();
      return validTypes.includes(upper) ? upper : 'MAIN';
    })();

    const [courses] = numericCourseId > 0
      ? await pool.query(
          'SELECT id, code, title, COALESCE(NULLIF(unit,0),units,0) unit, semester FROM courses WHERE id=? AND status=\'ACTIVE\' LIMIT 1',
          [numericCourseId],
        )
      : await pool.query(
          'SELECT id, code, title, COALESCE(NULLIF(unit,0),units,0) unit, semester FROM courses WHERE code=? AND status=\'ACTIVE\' LIMIT 1',
          [trimmedCode],
        );
    const course = courses[0];
    if (!course) {
      return res.status(404).json({
        ok: false,
        message: numericCourseId > 0 ? 'The selected course is no longer available.' : `No course found with code ${trimmedCode}.`,
      });
    }

    if (course.semester !== semester) {
      return res.status(400).json({
        ok: false,
        message: `This course belongs to ${course.semester.toLowerCase()} semester.`,
      });
    }

    const { isLocked, totalUnits } = await getRegistrationSummary(
      student.id,
      Number(sessionId),
      semester,
    );
    if (isLocked) {
      return res.status(400).json({
        ok: false,
        message:
          'Registration for this session and semester has already been submitted.',
      });
    }

    const newTotalUnits = totalUnits + (course.unit || 0);
    if (newTotalUnits > MAX_UNITS_PER_SEMESTER) {
      return res.status(400).json({
        ok: false,
        message: `You cannot register more than ${MAX_UNITS_PER_SEMESTER} units. Current: ${totalUnits}, course: ${course.unit}.`,
      });
    }

    const [existingRows] = await pool.query(
      `
      SELECT id
      FROM student_course_regs
      WHERE student_id = ?
        AND session_id = ?
        AND semester = ?
        AND course_id = ?
      LIMIT 1
      `,
      [student.id, Number(sessionId), semester, course.id],
    );

    if (existingRows.length) {
      await pool.query(
        `
        UPDATE student_course_regs
        SET reg_type = ?, units = ?
        WHERE id = ?
        `,
        [regTypeNormalized, course.unit, existingRows[0].id],
      );
    } else {
      await pool.query(
        `
        INSERT INTO student_course_regs
          (student_id, session_id, semester, course_id, reg_type, units)
        VALUES (?, ?, ?, ?, ?, ?)
        `,
        [
          student.id,
          Number(sessionId),
          semester,
          course.id,
          regTypeNormalized,
          course.unit,
        ],
      );
    }

    const summary = await getRegistrationSummary(
      student.id,
      Number(sessionId),
      semester,
    );

    return res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('apiAddCourse error:', err);
    return res.status(500).json({ ok: false, message: 'Error adding course.' });
  }
}

/**
 * POST /student/registration/api/remove
 */
export async function apiRemoveCourse(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) {
      return res.status(401).json({ ok: false, message: 'Not authenticated.' });
    }

    const { sessionId, semester, regId } = req.body;
    if (!sessionId || !semester || !regId) {
      return res
        .status(400)
        .json({ ok: false, message: 'Missing required fields.' });
    }

    const { isLocked } = await getRegistrationSummary(
      student.id,
      Number(sessionId),
      semester,
    );
    if (isLocked) {
      return res.status(400).json({
        ok: false,
        message:
          'Registration for this session and semester has already been submitted.',
      });
    }

    await pool.query(
      `
      DELETE FROM student_course_regs
      WHERE id = ?
        AND student_id = ?
        AND session_id = ?
        AND semester = ?
      `,
      [Number(regId), student.id, Number(sessionId), semester],
    );

    const summary = await getRegistrationSummary(
      student.id,
      Number(sessionId),
      semester,
    );

    return res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('apiRemoveCourse error:', err);
    return res
      .status(500)
      .json({ ok: false, message: 'Error removing course.' });
  }
}

/**
 * POST /student/registration/api/finish
 */
export async function apiFinishRegistration(req, res) {
  try {
    const student = await getCurrentStudent(req);
    if (!student) {
      return res.status(401).json({ ok: false, message: 'Not authenticated.' });
    }

    const { sessionId, semester } = req.body;
    if (!sessionId || !semester) {
      return res
        .status(400)
        .json({ ok: false, message: 'Session and semester are required.' });
    }

    const summary = await getRegistrationSummary(
      student.id,
      Number(sessionId),
      semester,
    );

    if (!summary.totalCourses) {
      return res.status(400).json({
        ok: false,
        message: 'You have not registered any courses yet.',
      });
    }

    if (summary.totalUnits > MAX_UNITS_PER_SEMESTER) {
      return res.status(400).json({
        ok: false,
        message: `Total units (${summary.totalUnits}) cannot exceed ${MAX_UNITS_PER_SEMESTER}.`,
      });
    }

    if (summary.isLocked) {
      // Already submitted; just return current token if present
      const [tokenRow] = await pool.query(
        `
        SELECT form_token
        FROM student_course_regs
        WHERE student_id = ?
          AND session_id = ?
          AND semester = ?
        LIMIT 1
        `,
        [student.id, Number(sessionId), semester],
      );

      const existingToken = tokenRow[0]?.form_token || null;
      return res.json({
        ok: true,
        alreadySubmitted: true,
        totalUnits: summary.totalUnits,
        totalCourses: summary.totalCourses,
        downloadUrl: existingToken
          ? `/student/registration/print?sessionId=${sessionId}&semester=${semester}&token=${existingToken}`
          : null,
      });
    }

    const paymentGate = await getCourseRegistrationPaymentGate(
      student,
      Number(sessionId),
      semester,
    );
    if (!paymentGate.eligible) return paymentGateError(res, paymentGate);

    const token = crypto.randomBytes(16).toString('hex');

    await pool.query(
      `
      UPDATE student_course_regs
      SET status = 'SUBMITTED', form_token = ?
      WHERE student_id = ?
        AND session_id = ?
        AND semester = ?
      `,
      [token, student.id, Number(sessionId), semester],
    );

    return res.json({
      ok: true,
      totalUnits: summary.totalUnits,
      totalCourses: summary.totalCourses,
      downloadUrl: `/student/registration/print?sessionId=${sessionId}&semester=${semester}&token=${token}`,
    });
  } catch (err) {
    console.error('apiFinishRegistration error:', err);
    return res
      .status(500)
      .json({ ok: false, message: 'Error finishing registration.' });
  }
}

/**
 * GET /student/registration/print?sessionId=...&semester=...&token=...
 * Printable HTML page (browser can "Save as PDF")
 */
/**
 * GET /student/registration/print?sessionId=...&semester=...&token=...
 * Printable HTML page (browser can "Save as PDF")
 */
export async function showCourseFormPrint(req, res) {
  try {
    const student = await getCurrentStudent(req);

    if (!student) {
      req.flash("error", "Please login.");
      return res.redirect("/login");
    }

    const { sessionId, semester, token } = req.query;

    // Load student profile
    const profile = await getStudentProfile(student.id);

    // Load import data (REAL programme/department/level)
    const [importRows] = await pool.query(
      "SELECT * FROM student_imports WHERE student_email = ? LIMIT 1",
      [student.username]
    );
    const importData = importRows[0] || {};

    // Values we need
    const departmentName =
      importData.department ||
      profile?.department_name ||
      "";

    const programmeName =
      importData.programme ||
      profile?.programme_name ||
      "";

    const studentLevel =
      importData.student_level ||
      profile?.level ||
      "";

    const profilePhone =
      profile?.phone ||
      importData.phone ||
      student.phone ||
      "";

    // FIX PHOTO URL
    let photoUrl = null;
    if (profile?.photo_path) {
      photoUrl = profile.photo_path.startsWith("/public")
        ? profile.photo_path
        : "/public" + profile.photo_path;
    }

    // Session
    const [sessionRows] = await pool.query(
      "SELECT * FROM sessions WHERE id = ? LIMIT 1",
      [sessionId]
    );
    const session = sessionRows[0];

    // Load courses
    const [rows] = await pool.query(
      `
      SELECT c.code, c.title, c.unit, r.reg_type
      FROM student_course_regs r
      JOIN courses c ON c.id = r.course_id
      WHERE r.student_id = ?
        AND r.session_id = ?
        AND r.semester = ?
        AND r.form_token = ?
        AND r.status = 'SUBMITTED'
      ORDER BY c.code ASC
    `,
      [student.id, sessionId, semester, token]
    );

    const totalUnits = rows.reduce((a, r) => a + r.unit, 0);

    // QR CODE
    const qrTargetUrl = `${req.protocol}://${req.get(
      "host"
    )}/verify/course-form/${token}`;

    return res.render("student/registration-print", {
      layout: false,
      title: "Course Form",
      student,
      session,
      semester,
      rows,
      totalUnits,
      qrTargetUrl,

      // FIXED FIELDS
      departmentName,
      programmeName,
      studentLevel,
      profilePhone,
      photoUrl,
    });
  } catch (err) {
    console.log("PRINT ERROR:", err);
    res.redirect("/student/registration");
  }
}
