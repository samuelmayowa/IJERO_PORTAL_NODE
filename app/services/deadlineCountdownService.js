import db from "../core/db.js";
import { resolveStudentPaymentContext } from "./studentPaymentScopeResolver.js";

let schemaPromise = null;

export async function ensureDeadlineCountdownSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const [columns] = await db.query(`SHOW COLUMNS FROM tuition_late_fee_rules`);
      const names = new Set((columns || []).map((column) => column.Field));
      const additions = [];
      if (!names.has("countdown_type")) additions.push(`ADD COLUMN countdown_type ENUM('SCHOOL_FEES','COURSE_REGISTRATION') NOT NULL DEFAULT 'SCHOOL_FEES' AFTER title`);
      if (!names.has("details_text")) additions.push(`ADD COLUMN details_text TEXT NULL AFTER notice_message`);
      if (!names.has("penalty_text")) additions.push(`ADD COLUMN penalty_text TEXT NULL AFTER details_text`);
      // Existing late-fee rules stay hidden until an admin reviews their scope
      // and explicitly enables the student countdown.
      if (!names.has("show_countdown")) additions.push(`ADD COLUMN show_countdown TINYINT(1) NOT NULL DEFAULT 0 AFTER penalty_text`);
      if (additions.length) {
        await db.query(`ALTER TABLE tuition_late_fee_rules ${additions.join(", ")}`);
      }
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  await schemaPromise;
}

function scopeMatches(rule, context) {
  const scope = String(rule.scope_type || "ALL").toUpperCase();
  if (scope === "ALL") return true;
  if (scope === "SCHOOL") return Number(rule.school_id) === Number(context.schoolId);
  if (scope === "DEPARTMENT") return Number(rule.department_id) === Number(context.departmentId);
  if (scope === "PROGRAMME") return Number(rule.programme_id) === Number(context.programmeId);
  return false;
}

export async function listStudentDeadlineCountdowns({
  studentId,
  publicUser,
  currentSessionId,
  semesterKey,
}) {
  if (!studentId || !currentSessionId) return [];
  await ensureDeadlineCountdownSchema();

  const context = await resolveStudentPaymentContext({
    studentId,
    publicUser,
    currentSessionId,
    semesterKey,
  });

  const [rules] = await db.query(
    `SELECT r.*, UNIX_TIMESTAMP(r.deadline_at) * 1000 AS deadline_epoch_ms
     FROM tuition_late_fee_rules r
     WHERE r.is_active = 1
       AND r.show_countdown = 1
       AND r.session_id = ?
       AND (UPPER(r.semester) = 'ALL' OR UPPER(r.semester) = ?)
     ORDER BY r.deadline_at ASC, r.id DESC`,
    [currentSessionId, String(semesterKey || "ALL").toUpperCase()],
  );

  return (rules || [])
    .filter((rule) => scopeMatches(rule, context))
    .map((rule) => ({
      id: Number(rule.id),
      type: String(rule.countdown_type || "SCHOOL_FEES").toUpperCase(),
      title: rule.title,
      deadlineEpochMs: Number(rule.deadline_epoch_ms),
      details: rule.details_text || rule.notice_message || "",
      penaltyText: rule.penalty_text || rule.notice_message || "",
      penaltyAmount: Number(rule.amount || 0),
      scope: rule.scope_type,
    }));
}
