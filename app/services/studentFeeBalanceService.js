import db from "../core/db.js";
import { listStudentScopedPaymentTypes } from "./studentPaymentScopeResolver.js";
import { listApplicableLatePaymentCharges } from "./latePaymentChargeService.js";

const money = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

function categoryFor(name, purpose) {
  const text = `${name || ""} ${purpose || ""}`.toLowerCase();
  if (/\b(?:application|admission|utme|form)\b/.test(text)) return "application";
  if (text.includes("faculty")) return "faculty";
  return "school";
}

function isSchoolFee(row) {
  return /school fee|school fees|student school fee|tuition fee/.test(
    `${row?.name || ""} ${row?.purpose || ""}`.toLowerCase(),
  );
}

export async function getStudentFeeBalance({ studentId, publicUser = null,
  currentSessionId, currentSessionName = "", semesterKey }) {
  const empty = { totalPayable: 0, totalPaid: 0, totalOutstanding: 0,
    totalCredit: 0, payableBreakdown: { school: 0, faculty: 0, application: 0 },
    paymentsBreakdown: { school: 0, faculty: 0, application: 0 }, paymentSummaryRows: [] };
  if (!studentId || !currentSessionId) return empty;

  const resolved = await listStudentScopedPaymentTypes({ studentId, publicUser,
    currentSessionId, semesterKey });
  const baseRows = (resolved.rows || []).map((row) => ({
    payment_type_id: Number(row.id), name: row.name, purpose: row.purpose,
    amount: money(row.amount), portal_charge: money(row.portal_charge),
    category: categoryFor(row.name, row.purpose), is_late_payment_charge: false,
  }));
  const lateCharges = await listApplicableLatePaymentCharges({ studentId, publicUser,
    currentSessionId, semesterKey, payableRows: resolved.rows || [] });
  const lateRows = (lateCharges.rows || []).map((charge) => ({
    payment_type_id: Number(charge.affected_payment_type_ids?.[0] || 0) || null,
    name: charge.name, purpose: charge.purpose, amount: money(charge.amount),
    portal_charge: 0, category: charge.category || "school",
    is_late_payment_charge: true, late_fee_rule_id: charge.late_fee_rule_id,
    affected_payment_type_ids: charge.affected_payment_type_ids || [],
  }));
  const rows = [...baseRows, ...lateRows];
  const typeIds = [...new Set(baseRows.map((row) => row.payment_type_id).filter(Boolean))];

  const [aliases] = await db.query(
    `SELECT matric_number FROM matric_number_aliases WHERE public_user_id=?`, [studentId]);
  const identifiers = [...new Set([resolved.context?.matric_number,
    publicUser?.matric_number, resolved.context?.username, publicUser?.username,
    resolved.context?.phone, publicUser?.phone, String(studentId),
    ...(aliases || []).map((row) => row.matric_number)]
    .map((value) => String(value || "").trim()).filter(Boolean))];

  const paidByType = new Map();
  if (typeIds.length && identifiers.length) {
    const [paidRows] = await db.query(
      `SELECT pi.payment_type_id, COALESCE(SUM(pi.amount),0) AS amount
         FROM payment_invoices pi
        WHERE pi.status='PAID'
          AND pi.payee_id IN (${identifiers.map(() => "?").join(",")})
          AND pi.payment_type_id IN (${typeIds.map(() => "?").join(",")})
          AND (pi.session_id=? OR (pi.session_id IS NULL AND
            (SELECT COUNT(DISTINCT pts.session_id) FROM payment_type_sessions pts
              WHERE pts.payment_type_id=pi.payment_type_id) <= 1))
        GROUP BY pi.payment_type_id`, [...identifiers, ...typeIds, currentSessionId]);
    for (const row of paidRows || []) paidByType.set(Number(row.payment_type_id), money(row.amount));
  }

  const legacySession = String(currentSessionName || "").trim();
  let legacyPaid = 0;
  if (legacySession && identifiers.length) {
    const [legacyRows] = await db.query(
      `SELECT COALESCE(SUM(amount),0) AS amount FROM payment_invoices
        WHERE status='PAID' AND payee_id IN (${identifiers.map(() => "?").join(",")})
          AND (payment_type_id IS NULL OR payment_type_id=0)
          AND TRIM(COALESCE(purpose,''))='School Fees'
          AND payment_meta LIKE '%"source":"legacy_student_payments"%'
          AND payment_meta LIKE ?`, [...identifiers, `%"legacy_session":"${legacySession}"%`]);
    legacyPaid = money(legacyRows?.[0]?.amount);
  }
  const legacyTarget = baseRows.find(isSchoolFee);
  if (legacyTarget && legacyPaid > 0) paidByType.set(legacyTarget.payment_type_id,
    money((paidByType.get(legacyTarget.payment_type_id) || 0) + legacyPaid));

  const remainingPaid = new Map(paidByType);
  const summaryRows = rows.map((row) => {
    const available = money(remainingPaid.get(row.payment_type_id) || 0);
    const paid = money(Math.min(row.amount, available));
    remainingPaid.set(row.payment_type_id, money(Math.max(available - paid, 0)));
    return { ...row, paid, outstanding: money(Math.max(row.amount - paid, 0)) };
  });
  const payableBreakdown = { school: 0, faculty: 0, application: 0 };
  const paymentsBreakdown = { school: 0, faculty: 0, application: 0 };
  for (const row of summaryRows) {
    payableBreakdown[row.category] = money(payableBreakdown[row.category] + row.amount);
    paymentsBreakdown[row.category] = money(paymentsBreakdown[row.category] + row.paid);
  }
  return {
    totalPayable: money(summaryRows.reduce((sum, row) => sum + row.amount, 0)),
    totalPaid: money(summaryRows.reduce((sum, row) => sum + row.paid, 0)),
    totalOutstanding: money(summaryRows.reduce((sum, row) => sum + row.outstanding, 0)),
    totalCredit: money([...remainingPaid.values()].reduce((sum, value) => sum + value, 0)),
    payableBreakdown, paymentsBreakdown, paymentSummaryRows: summaryRows,
  };
}
