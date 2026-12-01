import { pool } from "../../core/db.js";
import { listStudentScopedPaymentTypes } from "../../services/studentPaymentScopeResolver.js";
import { listApplicableLatePaymentCharges } from "../../services/latePaymentChargeService.js";
import { getStudentFeeBalance } from "../../services/studentFeeBalanceService.js";
import { listStudentDeadlineCountdowns } from "../../services/deadlineCountdownService.js";

/**
 * Small schema helper (prevents crashing if courses table columns differ:
 * e.g. code vs course_code, title vs name)
 */
const _columnsCache = new Map();

async function getTableColumns(tableName) {
  if (_columnsCache.has(tableName)) return _columnsCache.get(tableName);

  const [rows] = await pool.query(
    `
      SELECT COLUMN_NAME AS name
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
    `,
    [tableName],
  );

  const set = new Set((rows || []).map((r) => r.name));
  _columnsCache.set(tableName, set);
  return set;
}

function mapSemesterNameToKey(semesterName) {
  const n = String(semesterName || "")
    .trim()
    .toLowerCase();
  if (n.startsWith("first")) return "FIRST";
  if (n.startsWith("second")) return "SECOND";
  if (n.startsWith("summer")) return "SUMMER";
  return String(semesterName || "")
    .trim()
    .toUpperCase();
}

async function getCurrentSessionAndSemester() {
  const [sess] = await pool.query(
    `SELECT id, name FROM sessions WHERE is_current = 1 LIMIT 1`,
  );
  const [sems] = await pool.query(
    `SELECT id, name FROM semesters WHERE is_current = 1 LIMIT 1`,
  );

  const currentSession = sess?.[0] || null;
  const currentSemester = sems?.[0] || null;

  return {
    currentSession,
    currentSemester,
    semesterKey: mapSemesterNameToKey(currentSemester?.name),
  };
}

async function enrichWithCourseDetails(items, courseIdGetter) {
  // Pull course IDs
  const ids = Array.from(
    new Set(
      (items || [])
        .map((x) => courseIdGetter(x))
        .filter((v) => v !== null && v !== undefined),
    ),
  );

  if (!ids.length) return items;

  // Detect columns safely
  let cols;
  try {
    cols = await getTableColumns("courses");
  } catch {
    return items;
  }

  const codeCol = cols.has("code")
    ? "code"
    : cols.has("course_code")
      ? "course_code"
      : null;

  const titleCol = cols.has("title")
    ? "title"
    : cols.has("name")
      ? "name"
      : cols.has("course_title")
        ? "course_title"
        : null;

  // If we can't find any helpful columns, don't enrich
  if (!codeCol && !titleCol) return items;

  const selectParts = ["id"];
  if (codeCol) selectParts.push(`${codeCol} AS course_code`);
  else selectParts.push(`NULL AS course_code`);
  if (titleCol) selectParts.push(`${titleCol} AS course_title`);
  else selectParts.push(`NULL AS course_title`);

  const sql = `SELECT ${selectParts.join(", ")} FROM courses WHERE id IN (?)`;
  const [rows] = await pool.query(sql, [ids]);

  const map = new Map();
  (rows || []).forEach((r) => map.set(r.id, r));

  // attach to each item
  return (items || []).map((x) => {
    const cid = courseIdGetter(x);
    const c = map.get(cid);
    return {
      ...x,
      course_code: c?.course_code ?? null,
      course_title: c?.course_title ?? null,
    };
  });
}

// Student dashboard -> render your AdminLTE student page
export async function dashboard(req, res) {
  const publicUser = req.session?.publicUser || {};
  const studentId = publicUser?.id || null;
  let photo_path = publicUser.photo_path || null;

  // Fetch latest profile photo from DB if available
  if (studentId) {
    try {
      const [rows] = await pool.query(
        `SELECT file_path FROM student_photos
         WHERE student_id = ? AND photo_type = 'PROFILE'
         ORDER BY uploaded_at DESC LIMIT 1`,
        [studentId],
      );
      if (rows.length) photo_path = rows[0].file_path;
    } catch (err) {
      console.error("Error fetching student photo:", err);
    }
  }

  // ---- Dynamic dashboard data ----
  let currentSession = null;
  let currentSemester = null;
  let semesterKey = null;

  let totalRegisteredCourses = 0;
  let recentCourseRegistrations = [];
  let recentAttendance = [];

  let totalPaid = 0;
  let totalPayable = 0;
  let paymentsBreakdown = { school: 0, faculty: 0, application: 0 };
  let payableBreakdown = { school: 0, faculty: 0, application: 0 };
  let paymentSummaryRows = [];
  let recentPayments = [];
  let deadlineCountdowns = [];

  try {
    const cur = await getCurrentSessionAndSemester();
    currentSession = cur.currentSession;
    currentSemester = cur.currentSemester;
    semesterKey = cur.semesterKey;

    // 1) Total Registered Courses (CURRENT session + semester)
    // NOTE: counting SUBMITTED only as "registered"
    if (studentId && currentSession?.id && semesterKey) {
      const [cnt] = await pool.query(
        `
          SELECT COUNT(*) AS total
          FROM student_course_regs
          WHERE student_id = ?
            AND session_id = ?
            AND semester = ?
            AND status = 'SUBMITTED'
        `,
        [studentId, currentSession.id, semesterKey],
      );

      totalRegisteredCourses = Number(cnt?.[0]?.total || 0);

      // 2) Recent 4 course registrations (CURRENT session + semester)
      const [regs] = await pool.query(
        `
          SELECT
            id,
            course_id,
            reg_type,
            units,
            status,
            created_at
          FROM student_course_regs
          WHERE student_id = ?
            AND session_id = ?
            AND semester = ?
            AND status = 'SUBMITTED'
          ORDER BY created_at DESC
          LIMIT 4
        `,
        [studentId, currentSession.id, semesterKey],
      );

      recentCourseRegistrations = await enrichWithCourseDetails(
        regs || [],
        (r) => r.course_id,
      );
    }
  } catch (err) {
    console.error("Error building registration dashboard data:", err);
  }

  try {
    // 3) Recent 4 attendance across everything
    if (studentId) {
      const [att] = await pool.query(
        `
          SELECT
            id,
            course_id,
            status,
            check_in_at,
            created_at
          FROM student_attendance_records
          WHERE student_id = ?
          ORDER BY COALESCE(check_in_at, created_at) DESC
          LIMIT 4
        `,
        [studentId],
      );

      recentAttendance = await enrichWithCourseDetails(
        att || [],
        (a) => a.course_id,
      );
    }
  } catch (err) {
    console.error("Error building attendance dashboard data:", err);
  }
  try {
    if (studentId) {
      const resolved = await listStudentScopedPaymentTypes({
        studentId,
        publicUser,
        currentSessionId: currentSession?.id || null,
        semesterKey,
      });

      const categorizePayment = (name, purpose) => {
        const txt = `${name || ""} ${purpose || ""}`.toLowerCase();
        if (
          /\b(?:application|admission|utme|form)\b/.test(txt)
        ) {
          return "application";
        }
        if (txt.includes("faculty")) return "faculty";
        return "school";
      };

      totalPayable = 0;
      payableBreakdown = { school: 0, faculty: 0, application: 0 };
      paymentSummaryRows = [];

      for (const row of resolved.rows || []) {
        const amount = Number(row.amount || 0);
        const category = categorizePayment(row.name, row.purpose);

        totalPayable += amount;
        payableBreakdown[category] += amount;

        paymentSummaryRows.push({
          payment_type_id: row.id,
          name: row.name,
          purpose: row.purpose,
          amount,
          portal_charge: Number(row.portal_charge || 0),
          category,
        });
      }

      const lateCharges = await listApplicableLatePaymentCharges({
        studentId,
        publicUser,
        currentSessionId: currentSession?.id || null,
        semesterKey,
        payableRows: resolved.rows || [],
      });

      for (const charge of lateCharges.rows || []) {
        const amount = Number(charge.amount || 0);
        const category = charge.category || "school";

        totalPayable += amount;
        payableBreakdown[category] += amount;

        paymentSummaryRows.push({
          payment_type_id: null,
          name: charge.name,
          purpose: charge.purpose,
          amount,
          portal_charge: 0,
          category,
          is_late_payment_charge: true,
          late_fee_rule_id: charge.late_fee_rule_id,
        });
      }

      const resolvedIds = (resolved.rows || [])
        .map((row) => Number(row.id))
        .filter(Boolean);

      const categoryByTypeId = new Map(
        (resolved.rows || []).map((row) => [
          Number(row.id),
          categorizePayment(row.name, row.purpose),
        ]),
      );

      const payeeA =
        resolved.context?.matric_number || publicUser?.matric_number || "";
      const payeeB = resolved.context?.username || publicUser?.username || "";
      const payeeC = resolved.context?.phone || publicUser?.phone || "";
      const payeeD = String(studentId);

      let paidRows = [];
      let legacyPaidRows = [];

      if (resolvedIds.length) {
        const [rows] = await pool.query(
          `
            SELECT payment_type_id, purpose, amount
            FROM payment_invoices
            WHERE status = 'PAID'
              AND payee_id IN (?, ?, ?, ?)
              AND payment_type_id IN (?)
          `,
          [payeeA, payeeB, payeeC, payeeD, resolvedIds],
        );
        paidRows = rows || [];
      }

      const legacySessionName = String(currentSession?.name || "").trim();

      if (legacySessionName) {
        const [rows] = await pool.query(
          `
            SELECT purpose, amount
            FROM payment_invoices
            WHERE status = 'PAID'
              AND payee_id IN (?, ?, ?, ?)
              AND (payment_type_id IS NULL OR payment_type_id = 0)
              AND TRIM(COALESCE(purpose, '')) = 'School Fees'
              AND payment_meta LIKE '%"source":"legacy_student_payments"%'
              AND payment_meta LIKE ?
          `,
          [
            payeeA,
            payeeB,
            payeeC,
            payeeD,
            `%"legacy_session":"${legacySessionName}"%`,
          ],
        );
        legacyPaidRows = rows || [];
      }

      totalPaid = 0;
      paymentsBreakdown = { school: 0, faculty: 0, application: 0 };

      for (const row of paidRows || []) {
        const amt = Number(row.amount || 0);
        const category =
          categoryByTypeId.get(Number(row.payment_type_id)) ||
          categorizePayment("", row.purpose || "");

        totalPaid += amt;
        paymentsBreakdown[category] += amt;
      }

      for (const row of legacyPaidRows || []) {
        const amt = Number(row.amount || 0);
        totalPaid += amt;
        paymentsBreakdown.school += amt;
      }

      const [recentRows] = await pool.query(
        `
          SELECT
            rrr,
            purpose,
            amount,
            status,
            DATE(COALESCE(paid_at, created_at)) AS date
          FROM payment_invoices
          WHERE payee_id IN (?, ?, ?, ?)
          ORDER BY id DESC
          LIMIT 4
        `,
        [payeeA, payeeB, payeeC, payeeD],
      );

      recentPayments = recentRows || [];
    }
  } catch (err) {
    console.error("Error building payment dashboard data:", err);
  }

  let totalOutstanding = Math.max(Number(totalPayable) - Number(totalPaid), 0);
  let totalCredit = 0;
  try {
    const balance = await getStudentFeeBalance({ studentId, publicUser,
      currentSessionId: currentSession?.id, currentSessionName: currentSession?.name,
      semesterKey });
    ({ totalPayable, totalPaid, totalOutstanding, totalCredit,
      payableBreakdown, paymentsBreakdown, paymentSummaryRows } = balance);
  } catch (err) {
    console.error("Error calculating itemised student fee balance:", err);
  }

  try {
    deadlineCountdowns = await listStudentDeadlineCountdowns({
      studentId,
      publicUser,
      currentSessionId: currentSession?.id,
      semesterKey,
    });
    const appliedLateRuleIds = new Set(
      (paymentSummaryRows || [])
        .filter((row) => row.is_late_payment_charge)
        .map((row) => Number(row.late_fee_rule_id || 0))
        .filter(Boolean),
    );
    deadlineCountdowns = deadlineCountdowns.map((countdown) => {
      const expired = Number(countdown.deadlineEpochMs || 0) <= Date.now();
      if (
        expired &&
        countdown.type === "SCHOOL_FEES" &&
        !appliedLateRuleIds.has(Number(countdown.id))
      ) {
        return {
          ...countdown,
          penaltyAmount: 0,
          penaltyText: "This deadline has expired, but your payment record did not attract the late-payment charge.",
        };
      }
      if (
        expired &&
        countdown.type === "COURSE_REGISTRATION" &&
        totalRegisteredCourses > 0
      ) {
        return {
          ...countdown,
          penaltyAmount: 0,
          penaltyText: "This deadline has expired, and your course registration is already recorded.",
        };
      }
      return countdown;
    });
  } catch (err) {
    console.error("Error loading student deadline countdowns:", err);
  }

  res.render("pages/student", {
    title: "Student Dashboard",
    pageTitle: "Dashboard",

    // sidebar / layout compatibility
    user: res.locals.user || publicUser || null,
    allowedModules: res.locals.allowedModules || [],

    publicUser,
    photo_path,
    currentPage: "dashboard",

    // dashboard widgets
    currentSession,
    currentSemester,
    semesterKey,

    totalRegisteredCourses,
    recentCourseRegistrations,
    recentAttendance,
    totalPaid,
    totalPayable,
    totalOutstanding,
    totalCredit,
    paymentsBreakdown,
    payableBreakdown,
    paymentSummaryRows,
    recentPayments,
    deadlineCountdowns,
  });
}

export async function announcements(req,res,next){try{const userId=Number(req.session?.publicUser?.id||0);const [[profile]]=await pool.query(`SELECT * FROM student_profiles WHERE user_id=? LIMIT 1`,[userId]);const [[current]]=await pool.query(`SELECT id FROM sessions WHERE is_current=1 ORDER BY id DESC LIMIT 1`);const [rows]=await pool.query(`SELECT pa.*,ar.read_at FROM portal_announcements pa LEFT JOIN announcement_reads ar ON ar.announcement_id=pa.id AND ar.public_user_id=? WHERE pa.status='PUBLISHED' AND pa.audience_role IN ('student','both') AND pa.publish_at<=NOW() AND (pa.expires_at IS NULL OR pa.expires_at>NOW()) AND (pa.session_id IS NULL OR pa.session_id=?) AND (pa.school_id IS NULL OR pa.school_id=?) AND (pa.department_id IS NULL OR pa.department_id=?) AND (pa.programme_id IS NULL OR pa.programme_id=?) AND (pa.student_level IS NULL OR pa.student_level=?) AND (pa.course_assignment_id IS NULL OR EXISTS(SELECT 1 FROM student_course_regs scr JOIN course_assignments ca ON ca.course_id=scr.course_id AND ca.session_id=scr.session_id AND ca.semester=scr.semester WHERE scr.student_id=? AND scr.status='SUBMITTED' AND ca.id=pa.course_assignment_id)) ORDER BY FIELD(pa.priority,'URGENT','IMPORTANT','NORMAL'),pa.publish_at DESC`,[userId,current?.id||0,profile?.school_id||0,profile?.department_id||0,profile?.programme_id||0,profile?.level||'',userId]);if(rows.length)await pool.query(`INSERT IGNORE INTO announcement_reads (announcement_id,public_user_id) VALUES ?`,[rows.map(x=>[x.id,userId])]);res.render('applications/applicant-announcements',{layout:'layouts/adminlte',title:'Announcements',pageTitle:'Announcements',announcements:rows});}catch(error){next(error)}}

// GET /student/uniform
export async function uniformForm(req, res) {
  const personRole = "STUDENT";

  // Prefer public portal session → username as stable personId
  const pu = req.session?.publicUser || {};
  const personId = (
    pu.username ||
    req.user?.matricNumber ||
    req.session?.user?.matricNumber ||
    ""
  ).trim();

  let sessionId = null;
  try {
    const [cur] = await pool.query(
      "SELECT id FROM sessions WHERE is_current=1 LIMIT 1",
    );
    sessionId = cur?.[0]?.id ?? null;
  } catch {}

  // existing record (if any)
  let data = {};
  try {
    const [rows] = await pool.query(
      `SELECT * FROM uniform_measurements WHERE person_role=? AND person_id=? AND session_id <=> ? LIMIT 1`,
      [personRole, personId, sessionId],
    );
    data = rows[0] || {};
  } catch {}

  // dropdown data
  let schools = [],
    departments = [];
  try {
    const [r1] = await pool.query("SELECT id, name FROM schools ORDER BY name");
    const [r2] = await pool.query(
      "SELECT id, name, school_id FROM departments ORDER BY name",
    );
    schools = r1;
    departments = r2;
  } catch {}

  res.render("uniform/uniform", {
    title: "Uniform Measurement",
    pageTitle: "Uniform Measurement",
    mode: data?.id ? "edit" : "create",
    data,
    personRole,
    personId,
    sessionId,
    schools,
    departments,
  });
}

// POST /student/uniform
export async function saveUniform(req, res) {
  const b = req.body || {};
  const personRole = "STUDENT";

  const pu = req.session?.publicUser || {};
  const personId = (
    pu.username ||
    req.user?.matricNumber ||
    req.session?.user?.matricNumber ||
    ""
  ).trim();

  let sessionId = null;
  try {
    const [cur] = await pool.query(
      "SELECT id FROM sessions WHERE is_current=1 LIMIT 1",
    );
    sessionId = cur?.[0]?.id ?? null;
  } catch {}

  const sql = `
    INSERT INTO uniform_measurements
      (person_role, person_id, session_id, school_id, department_id, programme, level, entry_year,
       gender, height_cm, weight_kg, cap_size_cm, neck_cm, chest_cm, bust_cm, waist_cm, hips_cm,
       shoulder_cm, sleeve_cm, top_length_cm, trouser_len_cm, skirt_len_cm, shoe_size,
       color_cap, color_top, color_bottom, color_tie, status)
    VALUES (?,?,?,?,?,?,?,?,?,
            ?,?,?,?,?,?,?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,?)
    ON DUPLICATE KEY UPDATE
      school_id=VALUES(school_id), department_id=VALUES(department_id), programme=VALUES(programme),
      level=VALUES(level), entry_year=VALUES(entry_year), gender=VALUES(gender),
      height_cm=VALUES(height_cm), weight_kg=VALUES(weight_kg), cap_size_cm=VALUES(cap_size_cm),
      neck_cm=VALUES(neck_cm), chest_cm=VALUES(chest_cm), bust_cm=VALUES(bust_cm), waist_cm=VALUES(waist_cm),
      hips_cm=VALUES(hips_cm), shoulder_cm=VALUES(shoulder_cm), sleeve_cm=VALUES(sleeve_cm),
      top_length_cm=VALUES(top_length_cm), trouser_len_cm=VALUES(trouser_len_cm), skirt_len_cm=VALUES(skirt_len_cm),
      shoe_size=VALUES(shoe_size), color_cap=VALUES(color_cap), color_top=VALUES(color_top),
      color_bottom=VALUES(color_bottom), color_tie=VALUES(color_tie), status=VALUES(status)
  `;

  const params = [
    personRole,
    personId,
    sessionId,
    b.school_id || null,
    b.department_id || null,
    b.programme || null,
    b.level || null,
    b.entry_year || null,
    b.gender || null,
    b.height_cm || null,
    b.weight_kg || null,
    b.cap_size_cm || null,
    b.neck_cm || null,
    b.chest_cm || null,
    b.bust_cm || null,
    b.waist_cm || null,
    b.hips_cm || null,
    b.shoulder_cm || null,
    b.sleeve_cm || null,
    b.top_length_cm || null,
    b.trouser_len_cm || null,
    b.skirt_len_cm || null,
    b.shoe_size || null,
    b.color_cap || null,
    b.color_top || null,
    b.color_bottom || null,
    b.color_tie || null,
    b.complete === "1" ? "COMPLETED" : "DRAFT",
  ];

  try {
    await pool.query(sql, params);
  } catch {}

  req.flash(
    "success",
    b.complete === "1"
      ? "Uniform measurement submitted."
      : "Uniform measurement saved (draft).",
  );
  return res.redirect("/student/uniform");
}

// GET /student/uniform/print
export async function uniformPrint(req, res) {
  const personRole = "STUDENT";

  // stable id + potential name from session
  const pu = req.session?.publicUser || {};
  const personId = (
    pu.username ||
    req.user?.matricNumber ||
    req.session?.user?.matricNumber ||
    ""
  ).trim();

  let sessionId = null;
  try {
    const [cur] = await pool.query(
      "SELECT id FROM sessions WHERE is_current=1 LIMIT 1",
    );
    sessionId = cur?.[0]?.id ?? null;
  } catch {}

  const [rows] = await pool.query(
    `SELECT um.*, s.name AS school_name, d.name AS department_name
     FROM uniform_measurements um
     LEFT JOIN schools s ON s.id = um.school_id
     LEFT JOIN departments d ON d.id = um.department_id
     WHERE um.person_role=? AND um.person_id=? AND um.session_id <=> ? LIMIT 1`,
    [personRole, personId, sessionId],
  );
  const rec = rows[0] || {};

  // Build name: session → DB fallback → staff session
  let personName =
    pu.first_name || pu.last_name
      ? [pu.first_name, pu.middle_name, pu.last_name].filter(Boolean).join(" ")
      : "";

  if (!personName && personId) {
    try {
      const [pr] = await pool.query(
        "SELECT first_name, middle_name, last_name FROM public_users WHERE username=? LIMIT 1",
        [personId],
      );
      if (pr[0])
        personName = [pr[0].first_name, pr[0].middle_name, pr[0].last_name]
          .filter(Boolean)
          .join(" ");
    } catch {}
  }
  if (!personName) {
    personName =
      req.user?.full_name ||
      req.user?.fullName ||
      req.session?.user?.name ||
      "";
  }

  res.render("uniform/print", {
    title: "Uniform Measurement",
    pageTitle: "Uniform Measurement",
    record: rec,
    personRole,
    personId,
    personName,
    sessionId,
  });
}

export async function paymentValidationPage(req, res) {
  return res.render("student/payment-validation", {
    title: "Validate RRR",
    pageTitle: "Validate RRR",
    prefillRrr: String(req.query.rrr || "").trim(),
  });
}

export async function academicRecordPage(req, res) {
  const recordType = String(req.params.type || "").toLowerCase();
  const supported = new Set(["approved", "graduating-list", "transcript-draft"]);
  if (!supported.has(recordType)) return res.status(404).render("pages/error", {
    title: "Record not found",
    message: "The requested academic record page is not available.",
  });

  const [sessions] = await pool.query(
    "SELECT id, name, is_current FROM sessions ORDER BY is_current DESC, id DESC",
  );
  const [semesters] = await pool.query(
    "SELECT id, name, is_current FROM semesters ORDER BY is_current DESC, id ASC",
  );
  const selectedSessionId = String(req.query.session_id || sessions[0]?.id || "");
  const selectedSemesterId = String(req.query.semester_id || semesters[0]?.id || "");
  const meta = {
    approved: {
      title: "Approved Results",
      icon: "fa-check-circle",
      description: "Only results formally approved for the selected session and semester will appear here.",
      empty: "No approved result has been published for you for the selected session and semester.",
    },
    "graduating-list": {
      title: "Graduating List",
      icon: "fa-user-graduate",
      description: "Your graduation eligibility will appear here after the required academic review and approval.",
      empty: "No graduating-list decision has been published for your account yet.",
    },
    "transcript-draft": {
      title: "Draft Transcript",
      icon: "fa-file-alt",
      description: "This page will show your unofficial transcript after approved results have been compiled.",
      empty: "A draft transcript is not available yet because no compiled record has been published for your account.",
    },
  }[recordType];

  return res.render("student/academic-record-empty", {
    title: meta.title,
    pageTitle: meta.title,
    recordType,
    meta,
    sessions,
    semesters,
    selectedSessionId,
    selectedSemesterId,
  });
}
