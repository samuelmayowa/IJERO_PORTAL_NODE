// app/web/controllers/auth.controller.js
import bcrypt from "bcryptjs";
import { pool } from "../../core/db.js";
import { authenticate } from "../../services/user.service.js";
import { listStudentScopedPaymentTypes } from "../../services/studentPaymentScopeResolver.js";
import { listApplicableLatePaymentCharges } from "../../services/latePaymentChargeService.js";
import { getStudentFeeBalance } from "../../services/studentFeeBalanceService.js";
import { ensureMatriculationForPublicUser } from "../../services/matriculationService.js";
import { listStudentDeadlineCountdowns } from "../../services/deadlineCountdownService.js";

/** Render login page */
export function showLogin(_req, res) {
  res.render("pages/login", { title: "Login", pageTitle: "Login" });
}

/* -------------------- helpers for dashboard -------------------- */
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
  const [sessRows] = await pool.query(
    `SELECT id, name FROM sessions WHERE is_current = 1 LIMIT 1`,
  );
  const [semRows] = await pool.query(
    `SELECT id, name FROM semesters WHERE is_current = 1 LIMIT 1`,
  );

  const currentSession = sessRows?.[0] || null;
  const currentSemester = semRows?.[0] || null;

  return {
    currentSession,
    currentSemester,
    semesterKey: mapSemesterNameToKey(currentSemester?.name),
  };
}

async function enrichWithCourseDetails(items, courseIdGetter) {
  const list = Array.isArray(items) ? items : [];
  const ids = Array.from(
    new Set(
      list.map(courseIdGetter).filter((v) => v !== null && v !== undefined),
    ),
  );

  if (!ids.length) return list;

  let cols;
  try {
    cols = await getTableColumns("courses");
  } catch {
    return list;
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

  if (!codeCol && !titleCol) return list;

  const selectParts = ["id"];
  selectParts.push(
    codeCol ? `${codeCol} AS course_code` : `NULL AS course_code`,
  );
  selectParts.push(
    titleCol ? `${titleCol} AS course_title` : `NULL AS course_title`,
  );

  const [rows] = await pool.query(
    `SELECT ${selectParts.join(", ")} FROM courses WHERE id IN (?)`,
    [ids],
  );

  const map = new Map();
  (rows || []).forEach((r) => map.set(r.id, r));

  return list.map((x) => {
    const cid = courseIdGetter(x);
    const c = map.get(cid);
    return {
      ...x,
      course_code: c?.course_code ?? null,
      course_title: c?.course_title ?? null,
    };
  });
}
/* ------------------ end helpers for dashboard ------------------ */

/** Handle login, set session, and role-based redirect */
export async function doLogin(req, res) {
  try {
    const { username, password } = req.body || {};

    // 1) staff/admin authentication (existing logic)
    const user = await authenticate(username, password);
    if (!user) {
      // 2) try public_users (student/applicant)
      try {
        const loginIdentifier=String(username||'').trim();
        const [pub] = await pool.query(
          `SELECT DISTINCT pu.id,pu.role,pu.first_name,pu.middle_name,pu.last_name,
                  pu.username,pu.matric_number,pu.password_hash
           FROM public_users pu
           LEFT JOIN matric_number_aliases ma ON ma.public_user_id=pu.id
           WHERE TRIM(LOWER(pu.username)) = TRIM(LOWER(?))
              OR TRIM(LOWER(pu.matric_number)) = TRIM(LOWER(?))
              OR TRIM(LOWER(ma.matric_number)) = TRIM(LOWER(?))
           LIMIT 1`,
          [loginIdentifier,loginIdentifier,loginIdentifier],
        );

        if (pub.length) {
          const ok = await bcrypt.compare(password, pub[0].password_hash);
          if (ok) {
            delete req.session.portalAnnouncementPopups;
            req.session.publicUser = {
              id: pub[0].id,
              username: pub[0].username,
              role: pub[0].role,
              matric_number: pub[0].matric_number || null,
              full_name:
                `${pub[0].first_name || ""} ${pub[0].last_name || ""}`.trim(),
            };
            const usedMatricNumber=loginIdentifier.toLowerCase()!==String(pub[0].username||'').trim().toLowerCase();
            if(usedMatricNumber)req.session.publicUser.role='student';
            return res.redirect(usedMatricNumber||pub[0].role==='student'?'/student/dashboard':'/applicant/dashboard');
          }
        }
      } catch (e) {
        console.error("public user login error:", e);
      }

      req.flash?.("error", "Invalid username or password");
      return res.redirect("/login");
    }

    req.session.user = {
      id: user.id,
      name: user.fullName || user.username || "User",
      role: (user.role || "staff").toLowerCase(),
      roles: user.roles || [],
      username: user.username,
      email: user.email,
    };

    const r = req.session.user.role;

    if (
      [
        "superadmin",
        "administrator",
        "admin",
        "staff",
        "hod",
        "lecturer",
        "dean",
        "ict",
        "bursary",
        "registry",
        "admission officer",
        "auditor",
        "health center",
        "works",
        "library",
        "provost",
        "student union",
      ].includes(r)
    ) {
      return res.redirect("/dashboard");
    }

    if (r === "student") return res.redirect("/student/dashboard");
    if (r === "applicant") return res.redirect("/applicant/dashboard");

    return res.redirect("/dashboard");
  } catch (err) {
    console.error("Login error:", err);
    req.flash?.("error", "Login failed");
    return res.redirect("/login");
  }
}

/** Destroy session */
export function doLogout(req, res) {
  req.session.destroy(() => res.redirect("/login"));
}

// ---- public guards ----
async function publicUserHasRole(req, role) {
  const user=req.session?.publicUser;if(!user?.id)return false;
  if(user.role===role||user.base_role===role||user.roles?.includes(role))return true;
  try{const [[row]]=await pool.query(`SELECT 1 allowed FROM portal_user_roles WHERE public_user_id=? AND role=? LIMIT 1`,[user.id,role]);return Boolean(row);}catch{return user.role===role;}
}
export async function requireStudent(req, res, next) {
  if (await publicUserHasRole(req,"student")) {
    try { await ensureMatriculationForPublicUser(Number(req.session?.publicUser?.id||0)); } catch (error) { console.error("Matriculation reconciliation failed:",error.message); }
    return next();
  }
  return res.redirect("/login");
}
export async function requireApplicant(req, res, next) {
  if (await publicUserHasRole(req,"applicant")) return next();
  return res.redirect("/login");
}

export async function portalChooser(req,res){
  const user=req.session?.publicUser;if(!user)return res.redirect("/login");
  const [rows]=await pool.query(`SELECT role FROM portal_user_roles WHERE public_user_id=? ORDER BY FIELD(role,'applicant','student')`,[user.id]);
  return res.render("pages/portal-chooser",{layout:"layouts/site",title:"Choose Portal",roles:rows.map(row=>row.role),user});
}

export async function switchPortal(req,res){
  const user=req.session?.publicUser,role=String(req.params.role||"").toLowerCase();if(!user||!["applicant","student"].includes(role))return res.status(400).send("Invalid portal selection.");
  if(!(await publicUserHasRole(req,role)))return res.status(403).send("This portal has not been enabled for your account.");
  user.base_role=user.base_role||user.role;user.role=role;req.session.publicUser=user;return res.redirect(role==="student"?"/student/dashboard":"/applicant/dashboard");
}

// ---------- Register ----------
export async function showRegister(req, res) {
  const csrfToken = typeof req.csrfToken === "function" ? req.csrfToken() : "";
  return res.render("pages/register", {
    layout: "layouts/site",
    title: "Create Portal Account",
    csrfToken,
  });
}

/**
 * AJAX: student lookup by email + access_code in public_users
 */
export async function studentLookup(req, res) {
  try {
    const { email, access_code } = req.body || {};
    const emailTrim = (email || "").trim().toLowerCase();
    const codeTrim = (access_code || "").trim();

    if (!emailTrim || !codeTrim) {
      return res.status(400).json({
        ok: false,
        message: "Please provide both Email and Access Code.",
      });
    }

    if (codeTrim.length < 8) {
      return res.status(400).json({
        ok: false,
        message: "Access Code looks too short.",
      });
    }

    const [rows] = await pool.query(
      `
        SELECT
          id,
          role,
          first_name,
          middle_name,
          last_name,
          dob,
          state_of_origin,
          lga,
          phone,
          username,
          matric_number,
          access_code
        FROM public_users
        WHERE role = 'student'
          AND username = ?
          AND access_code = ?
        LIMIT 1
      `,
      [emailTrim, codeTrim],
    );

    if (!rows.length) {
      return res.status(404).json({
        ok: false,
        message:
          "No matching student record was found. Please check your Email and Access Code.",
      });
    }

    const stu = rows[0];

    return res.json({
      ok: true,
      student: {
        id: stu.id,
        first_name: stu.first_name || "",
        middle_name: stu.middle_name || "",
        last_name: stu.last_name || "",
        dob: stu.dob || "",
        state_of_origin: stu.state_of_origin || "",
        lga: stu.lga || "",
        phone: stu.phone || "",
        email: stu.username || emailTrim,
        matric_number: stu.matric_number || "",
      },
    });
  } catch (err) {
    console.error("Error in studentLookup:", err);
    return res.status(500).json({
      ok: false,
      message:
        "Sorry, we could not verify your details right now. Please try again.",
    });
  }
}

// REGISTER
export async function postRegister(req, res) {
  try {
    const {
      role,
      first_name,
      middle_name,
      last_name,
      dob,
      state_of_origin,
      lga,
      phone,
      email,
      username,
      password,
      access_code,
      agree,
      _preview,
    } = req.body || {};

    if (!role || !["student", "applicant"].includes(role)) {
      req.flash("error", "Please choose Applicant or Student.");
      return res.redirect("/register");
    }
    if (_preview !== "1") {
      req.flash("error", "Please click Preview, then Submit.");
      return res.redirect("/register");
    }
    if (!agree) {
      req.flash("error", "Please accept the terms and conditions.");
      return res.redirect("/register");
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      req.flash("error", "Please enter a valid email address.");
      return res.redirect("/register");
    }
    if (!password || password.trim().length < 8) {
      req.flash("error", "Password must be at least 8 characters long.");
      return res.redirect("/register");
    }

    const emailLower = email.trim().toLowerCase();
    const usernameFinal = (username || emailLower).trim().toLowerCase();
    const phoneTrim = (phone || "").trim();
    const dobTrim = (dob || "").trim();
    const firstTrim = (first_name || "").trim();
    const middleTrim = (middle_name || "").trim() || null;
    const lastTrim = (last_name || "").trim();

    const password_hash = await bcrypt.hash(password.trim(), 10);

    // ---------- STUDENT REGISTRATION ----------
    if (role === "student") {
      const codeTrim = (access_code || "").trim();

      if (!codeTrim || codeTrim.length < 8) {
        req.flash(
          "error",
          "A valid Access Code is required for Student registration.",
        );
        return res.redirect("/register");
      }

      const [rows] = await pool.query(
        `
          SELECT
            id,
            role,
            first_name,
            middle_name,
            last_name,
            username,
            matric_number,
            state_of_origin,
            lga,
            dob,
            phone
          FROM public_users
          WHERE role = 'student'
            AND username = ?
            AND access_code = ?
          LIMIT 1
        `,
        [emailLower, codeTrim],
      );

      if (!rows.length) {
        req.flash(
          "error",
          "Email and Access Code do not match any student record. Please check and try again.",
        );
        return res.redirect("/register");
      }

      const student = rows[0];

      const [dup] = await pool.query(
        "SELECT id FROM public_users WHERE username = ? AND id <> ? LIMIT 1",
        [usernameFinal, student.id],
      );
      if (dup.length) {
        req.flash(
          "error",
          "Sorry, that username is already in use. Please choose another one.",
        );
        return res.redirect("/register");
      }

      await pool.query(
        `
          UPDATE public_users
          SET
            first_name      = ?,
            middle_name     = ?,
            last_name       = ?,
            dob             = ?,
            state_of_origin = ?,
            lga             = ?,
            phone           = ?,
            username        = ?,
            password_hash   = ?,
            status          = 'ACTIVE'
          WHERE id = ?
        `,
        [
          firstTrim || student.first_name,
          middleTrim || student.middle_name,
          lastTrim || student.last_name,
          dobTrim || student.dob || null,
          state_of_origin || student.state_of_origin || null,
          lga || student.lga || null,
          phoneTrim || student.phone || null,
          usernameFinal,
          password_hash,
          student.id,
        ],
      );

      req.session.publicUser = {
        id: student.id,
        username: usernameFinal,
        role: "student",
        matric_number: student.matric_number || null,
        full_name: `${firstTrim || student.first_name || ""} ${
          lastTrim || student.last_name || ""
        }`.trim(),
      };

      const next = "/student/dashboard";
      return res.status(200).render("pages/register-success", {
        layout: false,
        title: "Registration Successful",
        next,
        full_name: `${firstTrim || student.first_name || ""} ${
          lastTrim || student.last_name || ""
        }`.trim(),
      });
    }

    // ---------- APPLICANT REGISTRATION ----------
    const [u1] = await pool.query(
      `SELECT id FROM public_users WHERE username = ? LIMIT 1`,
      [usernameFinal],
    );
    if (u1.length) {
      req.flash("error", "Username is already taken.");
      return res.redirect("/register");
    }

    const [ins] = await pool.query(
      `
      INSERT INTO public_users
      (role, first_name, middle_name, last_name, dob, state_of_origin, lga, phone, username, password_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `,
      [
        "applicant",
        firstTrim,
        middleTrim,
        lastTrim,
        dobTrim || null,
        state_of_origin || null,
        lga || null,
        phoneTrim || null,
        usernameFinal,
        password_hash,
      ],
    );

    req.session.publicUser = {
      id: ins.insertId,
      username: usernameFinal,
      role,
      matric_number: null,
      full_name: `${firstTrim} ${lastTrim}`.trim(),
    };

    const next = "/applicant/dashboard";
    return res.status(200).render("pages/register-success", {
      layout: false,
      title: "Registration Successful",
      next,
      full_name: `${firstTrim || ""} ${lastTrim || ""}`.trim(),
    });
  } catch (e) {
    console.error("register error:", e);
    req.flash("error", "Could not register. Try again.");
    return res.redirect("/register");
  }
}

// ---------- Student Password Reset ----------
export function showStudentReset(req, res) {
  const csrfToken = typeof req.csrfToken === "function" ? req.csrfToken() : "";
  return res.render("pages/student-reset", {
    layout: "layouts/site",
    title: "Reset Password (Student)",
    csrfToken,
  });
}

export async function postStudentReset(req, res) {
  try {
    const { role, surname, dob, phone } = req.body || {};
    const roleSafe = role === "applicant" ? "applicant" : "student";

    if (!surname || !dob || !phone) {
      req.flash("error", "Provide surname, date of birth and phone.");
      return res.redirect("/student/reset");
    }

    const [rows] = await pool.query(
      `
      SELECT id FROM public_users
      WHERE role = ? AND last_name = ? AND dob = ? AND phone = ?
      LIMIT 1
    `,
      [roleSafe, surname.trim(), dob, phone.trim()],
    );

    if (!rows.length) {
      req.flash("error", "We could not verify your details.");
      return res.redirect("/student/reset");
    }

    const pw = await bcrypt.hash("College1", 10);
    await pool.query(`UPDATE public_users SET password_hash = ? WHERE id = ?`, [
      pw,
      rows[0].id,
    ]);

    return res.render("pages/register-success", {
      layout: false,
      title: "Password Reset Successful",
      headingIcon: "fa-unlock-alt",
      headingText: "Password Reset Successful",
      messageHtml:
        "Password for your <b>" +
        roleSafe +
        "</b> account has been reset to <code>College1</code>.<br/>Use your username and this temporary password to sign in, then change it immediately.",
      primaryHref: "/login",
      primaryLabel: "Go to Login",
      secondaryHref: "/",
      secondaryLabel: "Homepage",
    });
  } catch (e) {
    console.error("reset error:", e);
    req.flash("error", "Could not reset password.");
    return res.redirect("/student/reset");
  }
}

/* -------------------- DYNAMIC student dashboard -------------------- */
export async function studentDashboard(req, res) {
  const publicUser = req.session?.publicUser || null;
  if (!publicUser || publicUser.role !== "student")
    return res.redirect("/login");

  const studentId = publicUser.id;

  const { currentSession, currentSemester, semesterKey } =
    await getCurrentSessionAndSemester();

  let totalRegisteredCourses = 0;
  let recentCourseRegistrations = [];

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

    const [regs] = await pool.query(
      `
        SELECT id, course_id, units, status, created_at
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

  let recentAttendance = [];
  if (studentId) {
    const [att] = await pool.query(
      `
        SELECT id, course_id, status, check_in_at, created_at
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

  let photo_path = null;
  try {
    const [rows] = await pool.query(
      `SELECT file_path
       FROM student_photos
       WHERE student_id = ? AND photo_type = 'PROFILE'
       ORDER BY uploaded_at DESC
       LIMIT 1`,
      [studentId],
    );
    photo_path = rows?.[0]?.file_path || null;
  } catch {}

  let totalPayable = 0;
  let totalPaid = 0;
  let payableBreakdown = { school: 0, faculty: 0, application: 0 };
  let paymentsBreakdown = { school: 0, faculty: 0, application: 0 };
  let paymentSummaryRows = [];
  let recentPayments = [];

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
          txt.includes("application") ||
          txt.includes("admission") ||
          txt.includes("utme") ||
          txt.includes("form")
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
      const [aliasRows] = await pool.query(
        `SELECT matric_number FROM matric_number_aliases WHERE public_user_id=?`,
        [studentId],
      );
      const paymentIdentifiers = [...new Set([
        payeeA,
        payeeB,
        payeeC,
        payeeD,
        ...(aliasRows || []).map(row => row.matric_number),
      ].map(value => String(value || '').trim()).filter(Boolean))];
      const identityPlaceholders = paymentIdentifiers.map(() => '?').join(',');

      let paidRows = [];
      let legacyPaidRows = [];

      if (resolvedIds.length) {
        const [rows] = await pool.query(
          `
            SELECT payment_type_id, purpose, amount
            FROM payment_invoices
            WHERE status = 'PAID'
              AND payee_id IN (${identityPlaceholders})
              AND payment_type_id IN (?)
          `,
          [...paymentIdentifiers, resolvedIds],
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
              AND payee_id IN (${identityPlaceholders})
              AND (payment_type_id IS NULL OR payment_type_id = 0)
              AND TRIM(COALESCE(purpose, '')) = 'School Fees'
              AND payment_meta LIKE '%"source":"legacy_student_payments"%'
              AND payment_meta LIKE ?
          `,
          [
            ...paymentIdentifiers,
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
          WHERE payee_id IN (${identityPlaceholders})
          ORDER BY id DESC
          LIMIT 4
        `,
        paymentIdentifiers,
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

  let dashboardAnnouncements = [];
  try {
    const [[profile]] = await pool.query(
      `SELECT school_id, department_id, programme_id, level FROM student_profiles WHERE user_id=? LIMIT 1`,
      [studentId],
    );
    [dashboardAnnouncements] = await pool.query(
      `SELECT pa.id,pa.title,pa.body,pa.priority,pa.publish_at,
              (ar.public_user_id IS NULL) AS is_unread
         FROM portal_announcements pa
         LEFT JOIN announcement_reads ar
           ON ar.announcement_id=pa.id AND ar.public_user_id=?
        WHERE pa.status='PUBLISHED'
          AND pa.audience_role IN ('student','both')
          AND pa.publish_at<=NOW()
          AND (pa.expires_at IS NULL OR pa.expires_at>NOW())
          AND (pa.session_id IS NULL OR pa.session_id=?)
          AND (pa.school_id IS NULL OR pa.school_id=?)
          AND (pa.department_id IS NULL OR pa.department_id=?)
          AND (pa.programme_id IS NULL OR pa.programme_id=?)
          AND (pa.student_level IS NULL OR pa.student_level=?)
          AND (pa.course_assignment_id IS NULL OR EXISTS (
            SELECT 1 FROM student_course_regs scr JOIN course_assignments ca
              ON ca.course_id=scr.course_id AND ca.session_id=scr.session_id AND ca.semester=scr.semester
            WHERE scr.student_id=? AND scr.status='SUBMITTED' AND ca.id=pa.course_assignment_id
          ))
        ORDER BY FIELD(pa.priority,'URGENT','IMPORTANT','NORMAL'),pa.publish_at DESC
        LIMIT 10`,
      [studentId,currentSession?.id||0,profile?.school_id||0,profile?.department_id||0,profile?.programme_id||0,profile?.level||'',studentId],
    );
  } catch (err) {
    console.error("Error loading student dashboard announcements:", err);
  }
  let dashboardAnnouncement=null;
  if(dashboardAnnouncements.length && !req.session.portalAnnouncementPopups?.student){
    dashboardAnnouncement=dashboardAnnouncements[0];
    req.session.portalAnnouncementPopups={...(req.session.portalAnnouncementPopups||{}),student:true};
  }

  let deadlineCountdowns = [];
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

  return res.render("pages/student-dashboard", {
    layout: "layouts/adminlte",
    _role: "student",
    _user: { full_name: publicUser.full_name || "Student" },
    user: res.locals.user || publicUser || null,
    publicUser,
    photo_path,

    allowedModules: [],
    currentPath: req.path || "",
    currentSession: currentSession || null,
    currentSemester: currentSemester || null,

    totalPayable,
    totalPaid,
    totalOutstanding,
    totalCredit,
    payableBreakdown,
    paymentsBreakdown,
    paymentSummaryRows,
    recentPayments,

    totalRegisteredCourses,
    recentCourseRegistrations,
    recentAttendance,
    deadlineCountdowns,
    announcements: dashboardAnnouncements,
    dashboardAnnouncement,
  });
}
export async function studentPaymentHistory(req, res) {
  const publicUser = req.session?.publicUser || null;
  if (!publicUser) return res.redirect("/login");

  const studentId = publicUser?.id || null;

  let photo_path = null;
  let payments = [];

  try {
    const [profileRows] = await pool.query(
      `
        SELECT sp.photo_path, sp.phone, pu.username, pu.matric_number
        FROM public_users pu
        LEFT JOIN student_profiles sp
          ON sp.user_id = pu.id
        WHERE pu.id = ?
        LIMIT 1
      `,
      [studentId],
    );

    const stu = profileRows?.[0] || null;
    photo_path = stu?.photo_path || null;

    const [aliasRows] = await pool.query(
      `SELECT matric_number FROM matric_number_aliases WHERE public_user_id=?`,
      [studentId],
    );

    const studentIdentifiers = [
      stu?.matric_number,
      publicUser?.matric_number,
      studentId,
      ...(aliasRows || []).map(row => row.matric_number),
    ]
      .map((value) => String(value ?? "").trim())
      .filter(Boolean)
      .filter((value, index, values) => values.indexOf(value) === index);

    if (studentIdentifiers.length) {
      const placeholders = studentIdentifiers.map(() => "?").join(", ");

      const [rows] = await pool.query(
        `
          SELECT
            order_id,
            rrr,
            purpose,
            amount,
            portal_charge,
            status,
            paid_at,
            created_at,
            DATE(COALESCE(paid_at, created_at)) AS date
          FROM payment_invoices
          WHERE TRIM(COALESCE(payee_id, '')) <> ''
            AND TRIM(payee_id) IN (${placeholders})
          ORDER BY id DESC
        `,
        studentIdentifiers,
      );

      payments = rows || [];
    } else {
      payments = [];
    }
  } catch (err) {
    console.error("Error loading student payment history:", err);
  }

  return res.render("pages/student-payment-history", {
    layout: "layouts/adminlte",
    _role: "student",
    _user: { full_name: publicUser.full_name || "Student" },
    user: res.locals.user || publicUser || null,
    publicUser,
    photo_path,
    allowedModules: [],
    currentPath: req.path || "",
    payments,
  });
}

/* ------------------ end dynamic student dashboard ------------------ */

export async function applicantDashboard(req, res, next) {
  try {
    const publicUser = req.session?.publicUser || {};
    const applicantUserId = Number(publicUser.id);

    if (!applicantUserId) {
      return res.redirect("/login");
    }

    let studentPortalAccess = null;
    const [[studentAccessRow]] = await pool.query(`SELECT t.applicant_application_id,t.status,pu.matric_number,EXISTS(SELECT 1 FROM portal_user_roles pur WHERE pur.public_user_id=pu.id AND pur.role='student') has_student_role FROM public_users pu LEFT JOIN applicant_student_transitions t ON t.public_user_id=pu.id WHERE pu.id=? ORDER BY t.id DESC LIMIT 1`,[applicantUserId]);
    if(Number(studentAccessRow?.has_student_role)===1){
      if(!studentAccessRow.matric_number){try{await ensureMatriculationForPublicUser(applicantUserId);}catch(error){console.error("Matriculation reconciliation failed:",error.message);}}
      const [[refreshed]]=await pool.query(`SELECT matric_number FROM public_users WHERE id=?`,[applicantUserId]);
      studentPortalAccess={matricNumber:refreshed?.matric_number||null};
    }

    const [sessRows] = await pool.query(
      `
        SELECT id, name
        FROM sessions
        WHERE is_current = 1
        LIMIT 1
      `,
    );

    const [applicationRows] = await pool.query(
      `
        SELECT
          aa.id,
          aa.application_number,
          aa.status,
          aa.created_at,
          aa.submitted_at,
          af.title,
          af.category,
          af.slug
        FROM applicant_applications aa
        JOIN application_forms af
          ON af.id = aa.application_form_id
        WHERE aa.applicant_user_id = ?
          AND aa.status <> 'WITHDRAWN'
        ORDER BY
          COALESCE(aa.submitted_at, aa.created_at) DESC,
          aa.id DESC
        LIMIT 5
      `,
      [applicantUserId],
    );

    const [applicationCountRows] = await pool.query(
      `
        SELECT
          SUM(
            CASE
              WHEN status IN (
                'SUBMITTED',
                'UNDER_REVIEW',
                'ADMITTED',
                'REJECTED'
              )
              THEN 1
              ELSE 0
            END
          ) AS submitted_count,

          SUM(
            CASE
              WHEN status IN (
                'DRAFT',
                'AWAITING_PAYMENT',
                'IN_PROGRESS'
              )
              THEN 1
              ELSE 0
            END
          ) AS in_progress_count
        FROM applicant_applications
        WHERE applicant_user_id = ?
          AND status <> 'WITHDRAWN'
      `,
      [applicantUserId],
    );

    const [paymentRows] = await pool.query(
      `
        SELECT
          pi.order_id,
          pi.rrr,
          pi.purpose,
          pi.amount,
          pi.portal_charge,
          pi.status,
          pi.method,
          pi.created_at,
          pi.paid_at,

          CASE
            WHEN aa.application_invoice_id = pi.id
              THEN 'APPLICATION'
            WHEN aa.acceptance_invoice_id = pi.id
              THEN 'ACCEPTANCE'
            WHEN aa.compulsory_invoice_id = pi.id THEN 'COMPULSORY'
            ELSE 'OTHER'
          END AS payment_stage

        FROM applicant_applications aa
        JOIN payment_invoices pi
          ON (
            pi.id = aa.application_invoice_id
            OR pi.id = aa.acceptance_invoice_id
            OR pi.id = aa.compulsory_invoice_id
          )
        WHERE aa.applicant_user_id = ?
        ORDER BY
          COALESCE(pi.paid_at, pi.created_at) DESC,
          pi.id DESC
        LIMIT 5
      `,
      [applicantUserId],
    );

    const [paymentSummaryRows] = await pool.query(
      `
        SELECT
          COALESCE(
            SUM(
              CASE
                WHEN pi.status = 'PAID'
                THEN
                  COALESCE(pi.amount, 0) +
                  COALESCE(pi.portal_charge, 0)
                ELSE 0
              END
            ),
            0
          ) AS total_paid,

          COALESCE(
            SUM(
              CASE
                WHEN pi.status = 'PAID'
                  AND aa.application_invoice_id = pi.id
                THEN
                  COALESCE(pi.amount, 0) +
                  COALESCE(pi.portal_charge, 0)
                ELSE 0
              END
            ),
            0
          ) AS application_paid,

          COALESCE(
            SUM(
              CASE
                WHEN pi.status = 'PAID'
                  AND aa.acceptance_invoice_id = pi.id
                THEN
                  COALESCE(pi.amount, 0) +
                  COALESCE(pi.portal_charge, 0)
                ELSE 0
              END
            ),
            0
          ) AS acceptance_paid,
          COALESCE(SUM(CASE WHEN pi.status='PAID' AND aa.compulsory_invoice_id=pi.id THEN COALESCE(pi.amount,0)+COALESCE(pi.portal_charge,0) ELSE 0 END),0) AS compulsory_paid

        FROM applicant_applications aa
        JOIN payment_invoices pi
          ON (
            pi.id = aa.application_invoice_id
            OR pi.id = aa.acceptance_invoice_id
            OR pi.id = aa.compulsory_invoice_id
          )
        WHERE aa.applicant_user_id = ?
      `,
      [applicantUserId],
    );

    const counts = applicationCountRows?.[0] || {};
    const paymentSummary = paymentSummaryRows?.[0] || {};
    const [announcementRows] = await pool.query(
      `SELECT pa.id,pa.title,pa.body,pa.priority,pa.publish_at,
              (ar.public_user_id IS NULL) is_unread
         FROM portal_announcements pa
         LEFT JOIN announcement_reads ar ON ar.announcement_id=pa.id AND ar.public_user_id=?
        WHERE status='PUBLISHED'
          AND audience_role IN ('applicant','both')
          AND publish_at<=NOW()
          AND (expires_at IS NULL OR expires_at>NOW())
          AND EXISTS (
            SELECT 1 FROM applicant_applications aa
            JOIN application_forms af ON af.id=aa.application_form_id
            WHERE aa.applicant_user_id=? AND aa.submitted_at IS NOT NULL
              AND (pa.session_id IS NULL OR pa.session_id=af.session_id)
              AND (pa.application_form_id IS NULL OR pa.application_form_id=aa.application_form_id)
              AND (pa.admission_status IS NULL OR pa.admission_status=aa.status)
              AND (pa.school_id IS NULL OR pa.school_id=CAST(JSON_UNQUOTE(JSON_EXTRACT(aa.form_data,'$.application_details.programme_choice.school_id')) AS UNSIGNED))
              AND (pa.department_id IS NULL OR pa.department_id=CAST(JSON_UNQUOTE(JSON_EXTRACT(aa.form_data,'$.application_details.programme_choice.department_id')) AS UNSIGNED))
              AND (pa.programme_id IS NULL OR pa.programme_id=CAST(JSON_UNQUOTE(JSON_EXTRACT(aa.form_data,'$.application_details.programme_choice.programme_id')) AS UNSIGNED))
          )
        ORDER BY FIELD(priority,'URGENT','IMPORTANT','NORMAL'),publish_at DESC
        LIMIT 10`,
      [applicantUserId,applicantUserId],
    );
    const [unreadAdmissionRows] = await pool.query(`SELECT id,title,message,action_url FROM portal_notifications WHERE public_user_id=? AND read_at IS NULL AND (notification_type IN ('ADMISSION_OFFER','ADMISSION_REVOKED','STUDENT_ACCESS_GRANTED','MATRIC_NUMBER_ASSIGNED') OR notification_type LIKE 'SCREENING\\_%') ORDER BY id DESC LIMIT 1`,[applicantUserId]);
    let dashboardAnnouncement=null;
    if(!unreadAdmissionRows?.[0] && announcementRows.length && !req.session.portalAnnouncementPopups?.applicant){
      dashboardAnnouncement=announcementRows[0];
      req.session.portalAnnouncementPopups={...(req.session.portalAnnouncementPopups||{}),applicant:true};
    }

    return res.render("pages/applicant-dashboard", {
      layout: "layouts/adminlte",
      _role: "applicant",
      _user: {
        full_name:
          publicUser.full_name ||
          publicUser.username ||
          "Applicant",
      },
      user: res.locals.user || publicUser,
      allowedModules: [],
      currentPath: req.originalUrl || req.path || "",

      currentSession: sessRows?.[0] || null,

      totalPaid:
        Number(paymentSummary.total_paid || 0),

      paymentsBreakdown: {
        application:
          Number(paymentSummary.application_paid || 0),
        acceptance:
          Number(paymentSummary.acceptance_paid || 0),
        compulsory:Number(paymentSummary.compulsory_paid||0),
      },

      submittedApplications:
        Number(counts.submitted_count || 0),

      inProgressApplications:
        Number(counts.in_progress_count || 0),

      recentApplications: applicationRows || [],
      recentPayments: paymentRows || [],
      announcements: announcementRows || [],
      dashboardAnnouncement,
      admissionPopup: unreadAdmissionRows?.[0] || null,
      studentPortalAccess,
    });
  } catch (error) {
    next(error);
  }
}

/* Legacy export names used in routes */
export { showLogin as getLogin };
export { doLogin as postLogin };
export { doLogout as logout };
