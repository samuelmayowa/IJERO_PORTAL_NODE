// app/web/controllers/publicPaymentController.js
import * as svc from "../../services/paymentService.js";
import * as remita from "../../services/remitaService.js";
import * as credo from "../../services/credoService.js";
import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import db from "../../core/db.js";
import { getResolvedPaymentTypeForStudent } from "../../services/studentPaymentScopeResolver.js";

const ONLINE_ENABLED = true;
const CREDO_UAT_ALLOWED_EMAILS = new Set([
  "darasimi@gmail.com",
  "moyingbenga@gmail.com",
  "temmybim@gmail.com",
  "blessingp@gmail.com",
]);

function resolveStageEnvironmentStid(stage) {
  const mode =
    String(process.env.REMITA_MODE || "test")
      .trim()
      .toLowerCase() === "live"
      ? "LIVE"
      : "TEST";

  const normalizedStage = String(stage || "")
    .trim()
    .toUpperCase();

  return String(
    process.env[
      `REMITA_${mode}_STID_${normalizedStage}`
    ] ||
    process.env[
      `REMITA_STID_${normalizedStage}`
    ] ||
    "",
  ).trim();
}

function resolveServiceTypeId(pt) {
  const nm = String(pt?.name || "")
    .trim()
    .toLowerCase();
  const byName =
    nm === "school fees"
      ? process.env.REMITA_STID_SCHOOL_FEES
      : nm === "application form"
        ? process.env.REMITA_STID_APPLICATION_FORM
        : nm === "compulsory"
          ? process.env.REMITA_STID_COMPULSORY
          : nm === "acceptance"
            ? process.env.REMITA_STID_ACCEPTANCE
            : nm === "utme"
              ? process.env.REMITA_STID_UTME
              : "";

  const fromRow =
    pt?.remita_service_type_id ||
    pt?.service_type_id ||
    pt?.remita_stid ||
    pt?.stid ||
    "";

  const paymentLabel = [
    pt?.name,
    pt?.purpose,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const stageEnvironmentStid =
    paymentLabel.includes("acceptance")
      ? resolveStageEnvironmentStid(
          "ACCEPTANCE_FEE",
        )
      : paymentLabel.includes("application")
        ? resolveStageEnvironmentStid(
            "APPLICATION_FORM",
          )
        : "";

  return String(
    fromRow ||
      stageEnvironmentStid ||
      byName ||
      process.env.REMITA_SERVICE_TYPE_ID ||
      process.env.REMITA_STID_DEFAULT ||
      "",
  ).trim();
}

function getInlineConfig() {
  const mode = (process.env.REMITA_MODE || "test").toLowerCase();

  const scriptUrl =
    mode === "live"
      ? String(
          process.env.REMITA_LIVE_INLINE_SCRIPT ||
            "https://login.remita.net/payment/v1/remita-pay-inline.bundle.js",
        ).trim()
      : String(
          process.env.REMITA_TEST_INLINE_SCRIPT ||
            "https://demo.remita.net/payment/v1/remita-pay-inline.bundle.js",
        ).trim();

  const publicKey =
    mode === "live"
      ? String(process.env.REMITA_LIVE_INLINE_PUBLIC_KEY || "").trim()
      : String(
          process.env.REMITA_TEST_INLINE_PUBLIC_KEY ||
            "QzAwMDAyNzEyNTl8MTEwNjE4NjF8OWZjOWYwNmMyZDk3MDRhYWM3YThiOThlNTNjZTE3ZjYxOTY5NDdmZWE1YzU3NDc0ZjE2ZDZjNTg1YWYxNWY3NWM4ZjMzNzZhNjNhZWZlOWQwNmJhNTFkMjIxYTRiMjYzZDkzNGQ3NTUxNDIxYWNlOGY4ZWEyODY3ZjlhNGUwYTY=",
        ).trim();

  return { mode, scriptUrl, publicKey };
}

function money(n) {
  const v = Number(n || 0);
  return `#${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function safe(v) {
  return v == null || v === "" ? "N/A" : String(v);
}
function wantsJson(req) {
  return (
    (req.headers["accept"] || "").includes("application/json") ||
    req.query.ajax === "1"
  );
}

function normalizeGateway(value) {
  const gateway = String(value || "")
    .trim()
    .toUpperCase();
  if (gateway === "CREDO") return "CREDO";
  if (gateway === "REMITA" || gateway === "ONLINE") return "REMITA";
  return "BANK";
}

function canUseCredo(req, emailOverride = "") {
  const publicUser = req.session?.publicUser || null;
  const role = String(publicUser?.role || "")
    .trim()
    .toLowerCase();

  const candidates = [
    publicUser?.email,
    publicUser?.username,
    publicUser?.email_address,
    emailOverride,
  ]
    .map((value) => String(value || "").trim().toLowerCase())
    .filter(Boolean);
  const approvedEmail = candidates.some((email) =>
    CREDO_UAT_ALLOWED_EMAILS.has(email),
  );
  if (!approvedEmail) return false;

  return ["applicant", "student"].includes(role) ||
    req.path === "/payment/payment-uat";
}

function publicPaymentBaseUrl(req) {
  return String(
    process.env.PAYMENT_UAT_BASE_URL ||
      `${req.protocol}://${req.get("host")}`,
  ).replace(/\/+$/, "");
}

function credoCallbackUrl(req) {
  return String(
    process.env.CREDO_CALLBACK_URL ||
      `${publicPaymentBaseUrl(req)}/payment/credo/callback`,
  ).trim();
}

async function startCredoPayment(req, invoice, paymentType) {
  const total = Number(invoice.amount || 0) + Number(invoice.portal_charge || 0);
  const totalAmount = Number.isFinite(total) ? total : 0;
  const payerName =
    String(invoice.payee_fullname || "").trim() ||
    String(invoice.payee_id || "").trim() ||
    "Portal Payer";
  const payerEmail = String(invoice.payee_email || "").trim() || "no-reply@example.com";
  const payerPhone = String(invoice.payee_phone || "").trim() || "00000000000";
  const description = String(
    invoice.purpose || paymentType?.purpose || paymentType?.name || "Payment",
  ).trim();

  let reference = String(invoice.gateway_reference || "").trim();
  let authorizationUrl = String(invoice.gateway_authorization_url || "").trim();

  if (!reference || !authorizationUrl) {
    const initialized = await credo.initializePayment({
      reference: invoice.order_id,
      amount: totalAmount,
      email: payerEmail,
      phone: payerPhone,
      fullName: payerName,
      description,
      callbackUrl: credoCallbackUrl(req),
    });
    reference = initialized.credoReference;
    authorizationUrl = initialized.authorizationUrl;
  }

  await svc.attachGatewayPayment(invoice.order_id, {
    gateway: "CREDO",
    reference,
    authorizationUrl,
  });
  await db.query(
    `UPDATE payment_invoices SET method='ONLINE', payment_gateway='CREDO' WHERE order_id=? LIMIT 1`,
    [invoice.order_id],
  );

  return { reference, authorizationUrl };
}

function drawLogoWatermark(doc) {
  try {
    const logoPath = path.resolve("app/web/public/img/logo.png");
    if (!fs.existsSync(logoPath)) return;
    const cols = 5,
      rows = 6,
      w = 60,
      h = 60,
      x0 = 80,
      y0 = 260,
      gx = 95,
      gy = 95;
    doc.save();
    doc.opacity(0.06);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++)
        doc.image(logoPath, x0 + c * gx, y0 + r * gy, { width: w, height: h });
    doc.restore();
  } catch {}
}
function drawReceiptTextWatermark(doc) {
  doc.save();
  doc.rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] });
  doc.fillColor("#e11d48").opacity(0.08);
  doc
    .font("Helvetica-Bold")
    .fontSize(72)
    .text(
      "PAYMENT RECEIPT",
      (doc.page.width - 600) / 2,
      doc.page.height / 2 - 36,
      { width: 600, align: "center" },
    );
  doc.opacity(1).fillColor("#111");
  doc.restore();
}
function centerLogo(doc) {
  try {
    const logoPath = path.resolve("app/web/public/img/logo.png");
    if (!fs.existsSync(logoPath)) return;
    doc.image(logoPath, (doc.page.width - 70) / 2, 38, {
      width: 70,
      height: 70,
    });
  } catch {}
}
function hr(doc, y = doc.y) {
  doc
    .strokeColor("#cfd2d4")
    .lineWidth(1)
    .moveTo(40, y)
    .lineTo(doc.page.width - 40, y)
    .stroke();
}
function twoColRow(doc, leftLabel, leftValue, rightLabel, rightValue, y) {
  const LxLabel = 50,
    LxVal = 140;
  const LlabelW = 90,
    LvalW = 200;
  const RxLabel = 360,
    RxVal = 450;
  const RlabelW = 90,
    RvalW = 90;

  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor("#111")
    .text(leftLabel, LxLabel, y, { width: LlabelW });
  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#111")
    .text(leftValue, LxVal, y, { width: LvalW });

  if (rightLabel) {
    doc
      .font("Helvetica-Bold")
      .fontSize(10)
      .fillColor("#111")
      .text(rightLabel, RxLabel, y, { width: RlabelW });
    doc
      .font("Helvetica")
      .fontSize(10)
      .fillColor("#111")
      .text(rightValue, RxVal, y, { width: RvalW });
  }

  const lh = Math.max(
    doc.heightOfString(String(leftValue), { width: LvalW }),
    rightLabel ? doc.heightOfString(String(rightValue), { width: RvalW }) : 0,
    14,
  );
  return y + lh + 6;
}

function renderInvoicePDF(res, p, inline = false, kind = "invoice") {
  const doc = new PDFDocument({ margin: 36, size: "A4" });
  const filename = `${p.order_id}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename="${filename}"`,
  );
  doc.pipe(res);

  drawLogoWatermark(doc);
  if (kind === "receipt") drawReceiptTextWatermark(doc);
  centerLogo(doc);

  doc.y = 120;

  const inst = String(
    p.institution_name || "EKITI STATE COLLEGE OF TECHNOLOGY, IJERO-EKITI",
  ).toUpperCase();
  const addr = String(
    p.institution_address || "PMB 316, IJERO EKITI, EKITI STATE OF NIGERIA",
  );
  doc
    .font("Helvetica-Bold")
    .fontSize(12.5)
    .fillColor("#111")
    .text(inst, { align: "center" });
  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#111")
    .text(addr, { align: "center" });

  const title = `${String(p.payment_type_name || "PAYMENT").toUpperCase()} ${kind === "receipt" ? "PAYMENT RECEIPT" : "INVOICE [NOT RECEIPT]"}`;
  doc.moveDown(0.8);
  doc
    .font("Helvetica-Bold")
    .fontSize(12.5)
    .fillColor("#111")
    .text(title, { align: "center" });

  hr(doc, doc.y + 10);
  doc.moveDown(1);

  const printedOn = new Date().toISOString().slice(0, 10);
  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor("#111")
    .text("SECTION A", 50, doc.y);
  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#111")
    .text(`Printed On: ${printedOn}`, 120, doc.y - 12);

  let y = doc.y + 12;
  y = twoColRow(
    doc,
    "Payee Name:",
    safe(p.payee_fullname),
    "Payee ID:",
    safe(p.payee_id),
    y,
  );
  y = twoColRow(
    doc,
    "Payee Email:",
    safe(p.payee_email),
    "Payee Phone:",
    safe(p.payee_phone),
    y,
  );
  y = twoColRow(
    doc,
    "Payment Purpose:",
    safe(p.purpose || p.payment_type_purpose),
    "",
    "",
    y,
  );

  hr(doc, y + 6);
  y += 16;

  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor("#111")
    .text("SECTION B", 50, y);
  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#111")
    .text("Payment Information", 120, y - 12);

  y += 12;
  const total = Number(p.amount || 0) + Number(p.portal_charge || 0);
  const statusText =
    safe(p.status) === "PAID" || kind === "receipt" ? "PAID" : "NOTPAID";

  y = twoColRow(
    doc,
    "RRR NUMBER:",
    safe(p.rrr || "N/A"),
    "Order ID:",
    safe(p.order_id),
    y,
  );
  y = twoColRow(
    doc,
    "Amount Due:",
    money(p.amount),
    "Processing Fee:",
    money(p.portal_charge),
    y,
  );
  y = twoColRow(doc, "Amount Payable:", money(total), "Status:", statusText, y);
  y = twoColRow(
    doc,
    "Payment Type:",
    safe(p.payment_type_name),
    "Academic Session:",
    "N/A",
    y,
  );

  hr(doc, y + 10);
  y = y + 18;

  const leftX = 50;
  const fullW = doc.page.width - 2 * 36 - (leftX - 36);
  const methodText =
    String(p.method).toUpperCase() === "ONLINE" || kind === "receipt"
      ? "Payment Method: Pay on REMITA (Online)."
      : `Payment Method: Pay your ${safe(p.payment_type_name)} ON REMITA PLATFORM in any of the bank listed below nationwide.`;

  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#111")
    .text(methodText, leftX, y, { width: fullW, lineGap: 1.4 });
  y = doc.y + 10;

  hr(doc, y);
  y += 6;
  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor("#111")
    .text("List of eligible Banks", 36, y, { align: "center" });
  y = doc.y + 6;

  const colStart = 50;
  const colW = Math.floor((doc.page.width - 2 * colStart) / 4);
  const rows = [
    ["First Bank", "WEMA Bank", "UBA", "Access Bank"],
    ["Diamond Bank Plc", "GTBank", "Keystone Bank", "First City Monument Bank"],
    [
      "Heritage Enterprise Bank",
      "Sterling Bank",
      "Mainstreet Bank",
      "Zenith Bank",
    ],
    ["Ecobank", "Fidelity Bank", "Union Bank", "Stanbic IBTC"],
    ["Polaris Bank", "Citi Bank", "Unity Bank", "Standard Chartered Bank"],
  ];

  doc.font("Helvetica-Bold").fontSize(10).fillColor("#111");
  for (const r of rows) {
    let x = colStart;
    let rowH = 0;
    for (let i = 0; i < 4; i++) {
      const text = r[i] || "";
      const h = doc.heightOfString(text, { width: colW });
      rowH = Math.max(rowH, h);
      doc.text(text, x, y, { width: colW });
      x += colW;
    }
    y += rowH + 6;
  }

  y += 4;
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor("#444")
    .text(
      "Please Note: Any payment made on any platform apart from REMITA platform stands the risk of loosing the fund.",
      36,
      y,
      { align: "center" },
    );

  const year = new Date().getFullYear();
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor("#666")
    .text(`Copyright EKCOHTECH ${year}`, 50, doc.page.height - 50, {
      align: "left",
    });

  doc.end();
}


async function getApplicationInvoiceContext(orderId) {
  const [rows] = await db.query(
    `
      SELECT
        inv.*,
        pt.name AS payment_type_name,
        pt.purpose AS payment_type_purpose,
        aa.id AS applicant_application_id,
        aa.applicant_user_id,
        aa.application_payment_status,
        aa.status AS application_status,
        CASE
          WHEN variation.fee_stage IS NOT NULL THEN variation.fee_stage
          WHEN aa.compulsory_invoice_id = inv.id THEN 'COMPULSORY'
          WHEN aa.acceptance_invoice_id = inv.id
            THEN 'ACCEPTANCE'
          ELSE 'APPLICATION'
        END AS payment_stage,
        af.id AS application_form_id,
        af.slug AS application_slug,
        af.title AS application_title
      FROM payment_invoices inv
      JOIN payment_types pt
        ON pt.id = inv.payment_type_id
      LEFT JOIN application_fee_variation_invoices variation
        ON variation.invoice_id = inv.id
      JOIN applicant_applications aa
        ON (
          aa.application_invoice_id = inv.id
          OR aa.acceptance_invoice_id = inv.id
          OR aa.compulsory_invoice_id = inv.id
          OR aa.id = variation.applicant_application_id
        )
      JOIN application_forms af
        ON af.id = aa.application_form_id
      WHERE inv.order_id = ?
      LIMIT 1
    `,
    [String(orderId || "").trim()],
  );

  return rows?.[0] || null;
}

function applicantOwnsApplicationInvoice(req, invoice) {
  const publicUser = req.session?.publicUser || null;

  return Boolean(
    publicUser &&
    String(publicUser.role || "").toLowerCase() === "applicant" &&
    Number(publicUser.id) === Number(invoice?.applicant_user_id),
  );
}


export async function applicationPaymentCheckout(req, res, next) {
  try {
    const orderId = String(req.params.orderId || "").trim();
    const invoice = await getApplicationInvoiceContext(orderId);

    if (!invoice) {
      return res.status(404).send("Application payment invoice not found.");
    }

    if (!applicantOwnsApplicationInvoice(req, invoice)) {
      return res.status(403).send(
        "You are not authorised to access this application payment.",
      );
    }

    if (String(invoice.status).toUpperCase() === "PAID") {
      return res.redirect("/applicant/dashboard");
    }

    return res.render("payment/application-checkout", {
      layout: false,
      title: "Application Payment",
      invoice,
      total:
        Number(invoice.amount || 0) +
        Number(invoice.portal_charge || 0),
      csrfToken: req.csrfToken?.(),
      messages: req.flash ? req.flash() : {},
      backUrl:
        `/applicant/applications/${encodeURIComponent(
          invoice.application_slug,
        )}`,
    });
  } catch (error) {
    next(error);
  }
}

export async function payApplicationOnline(
  req,
  res,
  next,
) {
  try {
    const orderId = String(
      req.params.orderId || "",
    ).trim();

    const invoice =
      await getApplicationInvoiceContext(orderId);

    if (!invoice) {
      return res
        .status(404)
        .send("Application payment invoice not found.");
    }

    if (!applicantOwnsApplicationInvoice(req, invoice)) {
      return res
        .status(403)
        .send(
          "You are not authorised to access this application payment.",
        );
    }

    if (
      String(invoice.status || "").toUpperCase() ===
      "PAID"
    ) {
      return res.redirect(
        `/applicant/applications/${encodeURIComponent(
          invoice.application_slug,
        )}/form`,
      );
    }

    return res.redirect(
      `/payment?from=application&order_id=${encodeURIComponent(
        orderId,
      )}`,
    );
  } catch (error) {
    next(error);
  }
}

export async function payApplicationAtBank(req, res, next) {
  try {
    const orderId = String(req.params.orderId || "").trim();
    const invoice = await getApplicationInvoiceContext(orderId);

    if (!invoice) {
      return res.status(404).send("Application payment invoice not found.");
    }

    if (!applicantOwnsApplicationInvoice(req, invoice)) {
      return res.status(403).send(
        "You are not authorised to access this application payment.",
      );
    }

    await db.query(
      `
        UPDATE payment_invoices
        SET method = 'BANK'
        WHERE id = ?
      `,
      [invoice.id],
    );

    return res.redirect(
      `/payment/print/${encodeURIComponent(
        orderId,
      )}?type=invoice&dl=0`,
    );
  } catch (error) {
    next(error);
  }
}

export async function paymentForm(req, res, next) {
  try {
    const uatMode = req.path === "/payment/payment-uat";
    const types = await svc.listActivePaymentTypes({ includeScoped: uatMode });

    const from = String(req.query.from || "").trim();
    const paymentTypeId = Number(req.query.payment_type_id || 0);
    const dashboardAmount = Number(req.query.dashboard_amount || 0);
    const dashboardBucket = String(req.query.dashboard_bucket || "")
      .trim()
      .toUpperCase();
    const publicUser =
      req.session?.publicUser || null;

    let applicationInvoice = null;

    if (from === "application") {
      const applicationOrderId = String(
        req.query.order_id || "",
      ).trim();

      applicationInvoice =
        await getApplicationInvoiceContext(
          applicationOrderId,
        );

      if (!applicationInvoice) {
        return res
          .status(404)
          .send(
            "Application payment invoice not found.",
          );
      }

      if (
        !applicantOwnsApplicationInvoice(
          req,
          applicationInvoice,
        )
      ) {
        return res
          .status(403)
          .send(
            "You are not authorised to access this application payment.",
          );
      }

      if (
        String(
          applicationInvoice.status || "",
        ).toUpperCase() === "PAID"
      ) {
        return res.redirect(
          `/applicant/applications/${encodeURIComponent(
            applicationInvoice.application_slug,
          )}/form`,
        );
      }
    }

    let selectedType = null;

    if (applicationInvoice) {
      selectedType = await svc.getPaymentType(
        applicationInvoice.payment_type_id,
      );
    }

    if (!selectedType && paymentTypeId > 0) {
      if (
        from === "student-dashboard" &&
        publicUser?.role === "student" &&
        publicUser?.id
      ) {
        selectedType = await getResolvedPaymentTypeForStudent({
          studentId: publicUser.id,
          publicUser,
          paymentTypeId,
        });
      }

      if (!selectedType) {
        selectedType = await svc.getPaymentType(paymentTypeId);
      }
    }

    let dbProfile = null;
    if (publicUser?.id) {
      const [profileRows] = await db.query(
        `
          SELECT
            pu.phone AS pu_phone,
            sp.phone AS student_phone
          FROM public_users pu
          LEFT JOIN student_profiles sp
            ON sp.user_id = pu.id
          WHERE pu.id = ?
          LIMIT 1
        `,
        [publicUser.id],
      );
      dbProfile = profileRows?.[0] || null;
    }

    const guessedEmail =
      publicUser?.email ||
      (String(publicUser?.username || "").includes("@")
        ? String(publicUser.username).trim()
        : "") ||
      "";

    const guessedPhone =
      dbProfile?.student_phone ||
      dbProfile?.pu_phone ||
      publicUser?.phone ||
      publicUser?.phone_number ||
      publicUser?.mobile ||
      req.session?.studentProfile?.phone ||
      req.session?.applicantProfile?.phone ||
      "";

    const dashboardPayeeId =
      publicUser?.matric_number ||
      publicUser?.username ||
      guessedPhone ||
      "";
    let dashboardPortalCharge = Number(selectedType?.portal_charge || 0);
    let portalChargeAlreadyPaid = false;

    if (from === "student-dashboard" && selectedType && dashboardPayeeId) {
      const chargeResolution = await svc.resolvePortalChargeOnce({
        paymentType: selectedType,
        payeeId: dashboardPayeeId,
        requestedCharge: dashboardPortalCharge,
      });
      dashboardPortalCharge = chargeResolution.portalCharge;
      portalChargeAlreadyPaid = chargeResolution.alreadyPaid;
    }

    const prefill =
      applicationInvoice && selectedType
        ? {
            source: "application",
            existing_order_id:
              applicationInvoice.order_id,
            payment_type_id:
              applicationInvoice.payment_type_id,
            amount:
              Number(applicationInvoice.amount || 0),
            portal_charge:
              Number(
                applicationInvoice.portal_charge || 0,
              ),
            purpose:
              applicationInvoice.purpose ||
              selectedType.purpose ||
              selectedType.name ||
              "",
            payee_id:
              applicationInvoice.payee_id || "",
            payee_fullname:
              applicationInvoice.payee_fullname || "",
            payee_email:
              applicationInvoice.payee_email || "",
            payee_phone:
              applicationInvoice.payee_phone || "",
            application_slug:
              applicationInvoice.application_slug,
            locked: true,
          }
        : from === "student-dashboard" &&
            selectedType
          ? {
              source: "student-dashboard",
              payment_type_id: selectedType.id,
              amount:
                Number.isFinite(dashboardAmount) &&
                dashboardAmount > 0
                  ? dashboardAmount
                  : selectedType.amount,
              portal_charge:
                dashboardPortalCharge,
              purpose:
                selectedType.purpose ||
                selectedType.name ||
                "",
              payee_id: dashboardPayeeId,
              payee_fullname:
                publicUser?.full_name || "",
              payee_email: guessedEmail,
              payee_phone: guessedPhone,
              dashboard_bucket:
                dashboardBucket,
              portal_charge_already_paid:
                portalChargeAlreadyPaid,
            }
          : null;

    const renderTypes =
      applicationInvoice && selectedType
        ? [selectedType]
        : from === "student-dashboard" &&
            selectedType &&
            !types.some(
              (type) =>
                Number(type.id) ===
                Number(selectedType.id),
            )
          ? [selectedType, ...types]
          : types;

    res.render("payment/public-payment", {
      title: "Other Payments",

      // do NOT show sidebar on payment page, even when user is logged in
      user: null,
      allowedModules: new Set(),
      currentPath: req.path || "",

      types: renderTypes,
      prefill,
      messages: req.flash ? req.flash() : {},
      csrfToken: req.csrfToken?.(),
      FAKE_RRR_ON: false,
      ONLINE_ENABLED,
      paymentAction: uatMode ? "/payment/payment-uat" : "/payment",
      uatMode,
      credoEnabled: canUseCredo(req),
    });
  } catch (e) {
    next(e);
  }
}

export async function fetchType(req, res, next) {
  try {
    const id = Number(req.params.id);
    const row = await svc.getPaymentType(id);
    if (!row) return res.status(404).json({ error: "Not found" });
    const publicUser = req.session?.publicUser || null;
    const payeeId =
      publicUser?.matric_number || publicUser?.username || "";
    const chargeResolution = payeeId
      ? await svc.resolvePortalChargeOnce({
          paymentType: row,
          payeeId,
          requestedCharge: row.portal_charge,
        })
      : { portalCharge: Number(row.portal_charge || 0), alreadyPaid: false };
    res.json({
      id: row.id,
      amount: row.amount,
      portal_charge: chargeResolution.portalCharge,
      portal_charge_already_paid: chargeResolution.alreadyPaid,
      name: row.name,
      purpose: row.purpose,
    });
  } catch (e) {
    next(e);
  }
}

export async function createInvoice(req, res, next) {
  try {
    const body = req.body || {};
    const gateway = normalizeGateway(body.gateway || body.method || "BANK");
    const method = gateway === "BANK" ? "BANK" : "ONLINE";

    if (gateway === "CREDO" && !canUseCredo(req, body.payee_email)) {
      const message =
        "Credo payments are currently restricted to approved UAT test accounts.";
      if (wantsJson(req)) return res.status(403).json({ ok: false, error: message });
      return res.status(403).send(message);
    }

    const existingOrderId = String(
      body.existing_order_id || "",
    ).trim();

    if (existingOrderId) {
      const invoice =
        await getApplicationInvoiceContext(
          existingOrderId,
        );

      if (!invoice) {
        throw new Error(
          "Application payment invoice not found.",
        );
      }

      if (
        !applicantOwnsApplicationInvoice(req, invoice)
      ) {
        return res.status(403).json({
          ok: false,
          error:
            "You are not authorised to use this application invoice.",
        });
      }

      if (
        String(invoice.status || "").toUpperCase() ===
        "PAID"
      ) {
        const completedUrl =
          `/applicant/applications/${encodeURIComponent(
            invoice.application_slug,
          )}/form`;

        if (wantsJson(req)) {
          return res.json({
            kind: "redirect",
            redirectUrl: completedUrl,
            order_id: invoice.order_id,
          });
        }

        return res.redirect(completedUrl);
      }

      if (gateway === "CREDO") {
        const paymentType = await svc.getPaymentType(invoice.payment_type_id);
        if (!paymentType) throw new Error("Application payment type was not found.");
        const started = await startCredoPayment(req, invoice, paymentType);
        if (wantsJson(req)) {
          return res.json({
            kind: "redirect",
            redirectUrl: started.authorizationUrl,
            order_id: invoice.order_id,
          });
        }
        return res.redirect(started.authorizationUrl);
      }

      let rrr = String(invoice.rrr || "")
        .trim()
        .replace(/[-\s]/g, "");

      if (!rrr) {
        const paymentType = await svc.getPaymentType(
          invoice.payment_type_id,
        );

        if (!paymentType) {
          throw new Error(
            "Application payment type was not found.",
          );
        }

        const total =
          Number(invoice.amount || 0) +
          Number(invoice.portal_charge || 0);

        const totalAmount =
          Number.isFinite(total) ? total : 0;

        const payerName =
          String(invoice.payee_fullname || "").trim() ||
          String(invoice.payee_id || "").trim() ||
          "Portal Payer";

        const payerEmail =
          String(invoice.payee_email || "").trim() ||
          "no-reply@example.com";

        const payerPhone =
          String(invoice.payee_phone || "").trim() ||
          "00000000000";

        const description =
          String(
            invoice.purpose ||
            paymentType.purpose ||
            paymentType.name ||
            "Payment",
          ).trim();

        const serviceTypeId =
          resolveServiceTypeId(paymentType);

        if (!serviceTypeId) {
          throw new Error(
            "Remita Service Type ID is not configured for this payment type.",
          );
        }

        // This is deliberately identical to the normal school-fee
        // RRR-generation payload.
        const generated = await remita.createRRR({
          orderId: String(Date.now()),
          amount: totalAmount,
          payerName,
          payerEmail,
          payerPhone,
          description,
          serviceTypeId,
          customFields: [
            {
              name: "Payer Name",
              value: payerName,
              type: "ALL",
            },
            {
              name: "Payer Email",
              value: payerEmail,
              type: "ALL",
            },
            {
              name: "Payer Phone",
              value: payerPhone,
              type: "ALL",
            },
            {
              name: "Portal OrderId",
              value: String(invoice.order_id),
              type: "ALL",
            },
          ],
        });

        rrr = String(generated.rrr || "").trim();

        await svc.attachRRR(
          invoice.order_id,
          rrr,
        );

        await db.query(
          `
            UPDATE payment_invoices
            SET remita_service_type_id = ?
            WHERE id = ?
          `,
          [serviceTypeId, invoice.id],
        );
      }

      await db.query(
        `
          UPDATE payment_invoices
          SET method = ?
          WHERE id = ?
        `,
        [
          method === "BANK" ? "BANK" : "ONLINE",
          invoice.id,
        ],
      );
      await db.query(
        `UPDATE payment_invoices SET payment_gateway='REMITA' WHERE id=?`,
        [invoice.id],
      );

      if (method === "ONLINE") {
        const forwardUrl =
          `/payment/forward/${encodeURIComponent(
            rrr,
          )}?order=${encodeURIComponent(
            invoice.order_id,
          )}`;

        if (wantsJson(req)) {
          return res.json({
            kind: "redirect",
            redirectUrl: forwardUrl,
            order_id: invoice.order_id,
          });
        }

        return res.redirect(forwardUrl);
      }

      const viewUrl =
        `/payment/print/${encodeURIComponent(
          invoice.order_id,
        )}?type=invoice&dl=0`;

      const downloadUrl =
        `/payment/print/${encodeURIComponent(
          invoice.order_id,
        )}?type=invoice&dl=1`;

      if (wantsJson(req)) {
        return res.json({
          ok: true,
          kind: "invoice",
          order_id: invoice.order_id,
          rrr,
          view_url: viewUrl,
          download_url: downloadUrl,
        });
      }

      return res.redirect(viewUrl);
    }

    const created = await svc.createInvoice({
      payment_type_id: body.payment_type_id,
      payee_id: body.payee_id,
      payee_fullname: body.payee_fullname,
      payee_email: body.payee_email,
      payee_phone: body.payee_phone,
      purpose: body.purpose,
      amount: body.amount,
      portal_charge_override: body.portal_charge,
      method,
      payment_gateway: gateway,
    });

    if (gateway === "CREDO") {
      const started = await startCredoPayment(req, {
        ...created,
        payee_id: body.payee_id,
        payee_fullname: body.payee_fullname,
        payee_email: body.payee_email,
        payee_phone: body.payee_phone,
        purpose: body.purpose,
      }, created.pt);
      if (wantsJson(req)) {
        return res.json({
          kind: "redirect",
          redirectUrl: started.authorizationUrl,
          order_id: created.order_id,
        });
      }
      return res.redirect(started.authorizationUrl);
    }

    const total = Number(created.amount) + Number(created.portal_charge);
    const totalAmount = Number.isFinite(total) ? total : 0;

    const rawName = (body.payee_fullname || "").toString().trim();
    const rawEmail = (body.payee_email || "").toString().trim();
    const rawPhone = (body.payee_phone || "").toString().trim();
    const rawPurpose = (body.purpose || created.pt?.purpose || "Payment")
      .toString()
      .trim();

    const payerName =
      rawName ||
      (body.payee_id ? String(body.payee_id).trim() : "Portal Payer");
    const payerEmail = rawEmail || "no-reply@example.com";
    const payerPhone = rawPhone || "00000000000";
    const description = rawPurpose || "Payment";

    const serviceTypeId = resolveServiceTypeId(created.pt);
    if (!serviceTypeId) {
      throw new Error(
        "Remita ServiceTypeId is not configured. Set REMITA_STID_* in .env or a STID column on payment_types.",
      );
    }

    const r = await remita.createRRR({
      orderId: String(Date.now()),
      amount: totalAmount,
      payerName,
      payerEmail,
      payerPhone,
      description,
      serviceTypeId,
      customFields: [
        { name: "Payer Name", value: payerName, type: "ALL" },
        { name: "Payer Email", value: payerEmail, type: "ALL" },
        { name: "Payer Phone", value: payerPhone, type: "ALL" },
        {
          name: "Portal OrderId",
          value: String(created.order_id),
          type: "ALL",
        },
      ],
    });

    await svc.attachRRR(created.order_id, r.rrr);

    if (method === "ONLINE") {
      const forwardUrl = `/payment/forward/${encodeURIComponent(r.rrr)}?order=${encodeURIComponent(created.order_id)}`;
      if (wantsJson(req))
        return res.json({
          kind: "redirect",
          redirectUrl: forwardUrl,
          order_id: created.order_id,
        });
      return res.redirect(forwardUrl);
    }

    if (wantsJson(req)) {
      return res.json({
        ok: true,
        order_id: created.order_id,
        rrr: r.rrr,
        view_url: `/payment/print/${encodeURIComponent(created.order_id)}?type=invoice&dl=0`,
        download_url: `/payment/print/${encodeURIComponent(created.order_id)}?type=invoice&dl=1`,
        kind: "invoice",
      });
    }
    res.redirect(
      `/payment/print/${encodeURIComponent(created.order_id)}?type=invoice&dl=0`,
    );
  } catch (e) {
    if (wantsJson(req))
      return res.status(400).json({ ok: false, error: e.message || "Failed" });
    next(e);
  }
}

export async function reprintForm(req, res, next) {
  try {
    const sessionUser = req.session?.publicUser || null;
    const backUrl =
      sessionUser?.role === "student" ? "/student/dashboard" : "/";
    const backLabel =
      sessionUser?.role === "student"
        ? "Back to Dashboard"
        : "EKSCOTECH Portal Home Page";

    const prefillRrr = String(req.query?.rrr || "").trim();

    res.render("payment/reprint", {
      title: "Reprint Invoice / Validate RRR",

      // prevent shared layout/sidebar crash on payment pages
      user: null,
      allowedModules: new Set(),
      currentPath: req.path || "",

      backUrl,
      backLabel,
      prefillRrr,
      messages: req.flash ? req.flash() : {},
      csrfToken: req.csrfToken?.(),
    });
  } catch (e) {
    next(e);
  }
}

export async function reprintDownload(req, res, next) {
  try {
    const ref = String(req.body.order_id || req.body.rrr || "")
      .trim()
      .replace(/[-\s]/g, "");
    if (!ref) throw new Error("Enter your Order ID or RRR");

    const [rows] = await db.query(
      `SELECT inv.*, pt.name AS payment_type_name, pt.purpose AS payment_type_purpose
         FROM payment_invoices inv
         JOIN payment_types pt ON pt.id=inv.payment_type_id
        WHERE inv.order_id=? OR inv.rrr=? OR inv.gateway_reference=? LIMIT 1`,
      [ref, ref, ref],
    );
    let inv = rows?.[0];
    if (!inv) throw new Error("Invoice/Receipt not found");

    if (inv.status !== "PAID") {
      try {
        const isCredo = String(inv.payment_gateway || "").toUpperCase() === "CREDO";
        const status = isCredo
          ? await credo.verifyTransaction(String(inv.gateway_reference))
          : inv.rrr
            ? await remita.verifyByRRR(String(inv.rrr))
            : await remita.verifyByOrderId(String(inv.order_id));
        const credoData = isCredo ? credo.verificationData(status) : null;
        const code = isCredo
          ? String(credoData?.status ?? "")
          : String(
              status?.status ||
                status?.responseCode ||
                status?.message ||
                status?.statuscode ||
                "",
            );
        const msg = String(
          status?.statusMessage ||
            status?.statusmessage ||
            status?.responseMessage ||
            "",
        );
        const expectedAmount = Math.round(
          (Number(inv.amount || 0) + Number(inv.portal_charge || 0)) * 100,
        );
        const paid = isCredo
          ? credo.isSuccessful(status) &&
            Number(credoData?.transAmount) === expectedAmount &&
            (!credoData?.businessRef || String(credoData.businessRef) === String(inv.order_id))
          : /(^00$)|(^01$)/.test(code) ||
            /success|approved/i.test(code) ||
            /success|approved/i.test(msg);

        if (paid) {
          await svc.markPaid(
            inv.order_id,
            isCredo
              ? { gateway: "CREDO", credo: status, gateway_reference: inv.gateway_reference }
              : { remita: status },
          );
          const [r2] = await db.query(
            `SELECT inv.*, pt.name AS payment_type_name, pt.purpose AS payment_type_purpose
               FROM payment_invoices inv
               JOIN payment_types pt ON pt.id=inv.payment_type_id
              WHERE inv.order_id=? LIMIT 1`,
            [inv.order_id],
          );
          inv = r2?.[0] || inv;
        }
      } catch (e) {}
    }

    const fromStudentHistory =
      String(
        req.body?.studentHistory ||
        req.query?.studentHistory ||
        "",
      ) === "1";

    const kind =
      inv.status === "PAID"
        ? "receipt"
        : fromStudentHistory
          ? "unconfirmed"
          : "invoice";

    if (wantsJson(req)) {
      return res.json({
        ok: true,
        order_id: inv.order_id,
        kind,
        viewUrl: `/payment/print/${encodeURIComponent(inv.order_id)}?type=${kind}&dl=0`,
        downloadUrl: `/payment/print/${encodeURIComponent(inv.order_id)}?type=${kind}&dl=1`,
      });
    }
    if (kind === "unconfirmed") {
      return renderUnconfirmedPaymentSlip(
        res,
        inv,
        false,
      );
    }

    return renderInvoicePDF(res, inv, false, kind);
  } catch (e) {
    if (wantsJson(req))
      return res.status(400).json({ ok: false, error: e.message || "Failed" });
    req.flash?.("error", e.message || "Not found");
    res.redirect("/payment/reprint");
  }
}


function renderUnconfirmedPaymentSlip(
  res,
  inv,
  inline = true,
) {
  const doc = new PDFDocument({
    size: "A4",
    margin: 42,
    info: {
      Title: "Unconfirmed Payment Slip",
      Subject: "Payment requiring Bursary validation",
    },
  });

  const safeReference = String(
    inv.rrr ||
    inv.order_id ||
    "payment",
  ).replace(/[^a-zA-Z0-9_-]/g, "-");

  const filename =
    `unconfirmed-payment-slip-${safeReference}.pdf`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename="${filename}"`,
  );

  doc.pipe(res);

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;

  const logoPath = path.resolve(
    "app/web/public/img/logo.png",
  );

  /*
   * Strong scattered logo watermarks.
   * These are deliberately visible because the document
   * must never be mistaken for an official receipt.
   */
  if (fs.existsSync(logoPath)) {
    const logoPositions = [
      [55, 135],
      [255, 135],
      [455, 135],
      [55, 390],
      [255, 390],
      [455, 390],
      [55, 645],
      [255, 645],
      [455, 645],
    ];

    doc.opacity(0.13);

    for (const [x, y] of logoPositions) {
      doc.image(logoPath, x, y, {
        fit: [82, 82],
        align: "center",
      });
    }
  }

  /*
   * Strong repeated text watermarks.
   */
  const watermarkRows = [
    {
      y: 170,
      text: "UNCONFIRMED PAYMENT SLIP",
    },
    {
      y: 290,
      text: "THIS IS NOT A RECEIPT",
    },
    {
      y: 410,
      text: "UNCONFIRMED PAYMENT SLIP",
    },
    {
      y: 530,
      text: "THIS IS NOT A RECEIPT",
    },
    {
      y: 650,
      text: "UNCONFIRMED PAYMENT SLIP",
    },
    {
      y: 760,
      text: "THIS IS NOT A RECEIPT",
    },
  ];

  for (const watermark of watermarkRows) {
    doc.save();

    doc
      .opacity(0.18)
      .fillColor("#b91c1c")
      .font("Helvetica-Bold")
      .fontSize(24)
      .rotate(-24, {
        origin: [pageWidth / 2, watermark.y],
      })
      .text(
        watermark.text,
        25,
        watermark.y,
        {
          width: pageWidth - 50,
          align: "center",
        },
      );

    doc.restore();
  }

  doc.opacity(1).fillColor("#111827");

  if (fs.existsSync(logoPath)) {
    doc.image(
      logoPath,
      pageWidth / 2 - 34,
      38,
      {
        fit: [68, 68],
      },
    );
  }

  doc
    .font("Helvetica-Bold")
    .fontSize(15)
    .text(
      "EKITI STATE COLLEGE OF TECHNOLOGY, IJERO-EKITI",
      42,
      112,
      {
        width: pageWidth - 84,
        align: "center",
      },
    );

  doc
    .font("Helvetica")
    .fontSize(9)
    .text(
      "P.M.B. 200, Ijero-Ekiti, Ekiti State, Nigeria",
      {
        width: pageWidth - 84,
        align: "center",
      },
    );

  doc
    .moveDown(0.8)
    .font("Helvetica-Bold")
    .fontSize(17)
    .fillColor("#b91c1c")
    .text(
      "UNCONFIRMED PAYMENT SLIP",
      {
        align: "center",
      },
    );

  doc
    .fontSize(12)
    .text(
      "THIS IS NOT A RECEIPT",
      {
        align: "center",
        underline: true,
      },
    );

  doc
    .moveDown(0.8)
    .strokeColor("#991b1b")
    .lineWidth(1.2)
    .moveTo(42, doc.y)
    .lineTo(pageWidth - 42, doc.y)
    .stroke();

  doc.moveDown(1);

  const leftX = 52;
  const labelWidth = 145;
  const valueX = leftX + labelWidth;
  const valueWidth = pageWidth - valueX - 52;

  function paymentField(label, value) {
    const y = doc.y;

    doc
      .fillColor("#111827")
      .font("Helvetica-Bold")
      .fontSize(10)
      .text(label, leftX, y, {
        width: labelWidth,
      });

    doc
      .font("Helvetica")
      .text(
        String(value || "N/A"),
        valueX,
        y,
        {
          width: valueWidth,
        },
      );

    doc.moveDown(0.7);
  }

  paymentField(
    "Student / Payer Name:",
    inv.payee_fullname,
  );

  paymentField(
    "Matric / Payee ID:",
    inv.payee_id,
  );

  paymentField(
    "Payment Purpose:",
    inv.payment_type_name ||
      inv.payment_type_purpose ||
      inv.purpose,
  );

  paymentField(
    "RRR:",
    inv.rrr,
  );

  paymentField(
    "Order ID:",
    inv.order_id,
  );

  paymentField(
    "Amount:",
    `NGN ${Number(
      inv.amount || 0,
    ).toLocaleString("en-NG", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`,
  );

  paymentField(
    "Portal Charge:",
    `NGN ${Number(
      inv.portal_charge || 0,
    ).toLocaleString("en-NG", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`,
  );

  paymentField(
    "Portal Status:",
    String(inv.status || "PENDING").toUpperCase(),
  );

  paymentField(
    "Slip Generated:",
    new Date().toLocaleString("en-GB"),
  );

  doc.moveDown(0.7);

  const noticeTop = doc.y;

  doc
    .roundedRect(
      48,
      noticeTop,
      pageWidth - 96,
      166,
      7,
    )
    .fillAndStroke("#fff7ed", "#c2410c");

  doc
    .fillColor("#7c2d12")
    .font("Helvetica-Bold")
    .fontSize(10)
    .text(
      "IMPORTANT VALIDATION NOTICE",
      62,
      noticeTop + 12,
      {
        width: pageWidth - 124,
        align: "center",
      },
    );

  doc
    .fillColor("#111827")
    .font("Helvetica")
    .fontSize(9.3)
    .text(
      "Unfortunately, this payment could not be confirmed from Remita at this time. This may mean that the payment was made through the former portal without returning to validate the RRR, or that the transaction was not completed successfully.\n\n" +
      "If you believe the payment was successful, please take this Unconfirmed Payment Slip to the Bursary at the Administrative Block for direct validation on Remita.\n\n" +
      "THIS SLIP MUST BE SIGNED AND STAMPED BY THE COLLEGE BURSAR.\n\n" +
      "After validation, return the signed and stamped slip to the ICT Unit for the payment to be reviewed and updated on the portal.",
      62,
      noticeTop + 32,
      {
        width: pageWidth - 124,
        align: "justify",
        lineGap: 2,
      },
    );

  doc.y = noticeTop + 182;

  doc
    .fillColor("#111827")
    .font("Helvetica-Bold")
    .fontSize(10)
    .text(
      "BURSARY VALIDATION",
      {
        align: "center",
      },
    );

  doc.moveDown(1.6);

  const signatureY = doc.y + 18;

  doc
    .strokeColor("#111827")
    .lineWidth(0.8)
    .moveTo(55, signatureY)
    .lineTo(235, signatureY)
    .stroke();

  doc
    .moveTo(pageWidth - 235, signatureY)
    .lineTo(pageWidth - 55, signatureY)
    .stroke();

  doc
    .font("Helvetica")
    .fontSize(9)
    .text(
      "Bursar's Signature / Date",
      55,
      signatureY + 5,
      {
        width: 180,
        align: "center",
      },
    );

  doc.text(
    "Official Bursary Stamp",
    pageWidth - 235,
    signatureY + 5,
    {
      width: 180,
      align: "center",
    },
  );

  doc
    .fillColor("#b91c1c")
    .font("Helvetica-Bold")
    .fontSize(10)
    .text(
      "THIS DOCUMENT IS NOT PROOF OF PAYMENT AND MUST NOT BE ACCEPTED AS A RECEIPT.",
      48,
      pageHeight - 58,
      {
        width: pageWidth - 96,
        align: "center",
      },
    );

  doc.end();
}

export async function print(req, res, next) {
  const orderId = String(req.params.orderId || "").trim();
  const requestedType = String(
    req.query.type || "invoice",
  ).toLowerCase();

  let kind = ["receipt", "invoice", "unconfirmed"].includes(
    requestedType,
  )
    ? requestedType
    : "invoice";
  const inline = !(
    String(req.query.dl || "") === "1" || String(req.query.dl || "") === "true"
  );

  if (!orderId)
    return res
      .status(400)
      .set("Content-Type", "text/plain")
      .send("Missing orderId");

  try {
    const [rows] = await db.query(
      `SELECT inv.*, pt.name AS payment_type_name, pt.purpose AS payment_type_purpose
         FROM payment_invoices inv
         JOIN payment_types pt ON pt.id=inv.payment_type_id
        WHERE inv.order_id=? LIMIT 1`,
      [orderId],
    );
    const inv = rows?.[0];
    if (!inv)
      return res
        .status(404)
        .set("Content-Type", "text/plain")
        .send("Not found");

    if (
      kind === "unconfirmed" &&
      String(inv.status || "").toUpperCase() === "PAID"
    ) {
      kind = "receipt";
    }

    if (
      kind === "receipt" &&
      String(inv.status || "").toUpperCase() !== "PAID"
    ) {
      kind = "invoice";
    }

    if (kind === "unconfirmed") {
      return renderUnconfirmedPaymentSlip(
        res,
        inv,
        inline,
      );
    }

    return renderInvoicePDF(
      res,
      inv,
      inline,
      kind,
    );
  } catch (err) {
    console.error("[print] error:", err);
    res
      .status(500)
      .set("Content-Type", "text/plain")
      .send("Failed to generate PDF");
  }
}

async function renderGatewayResult(req, res, orderId, paid) {
  const applicationInvoice = await getApplicationInvoiceContext(String(orderId));

  if (paid && applicationInvoice) {
    const applicationReceiptUrl =
      `/payment/print/${encodeURIComponent(orderId)}?type=receipt&dl=0`;
    const applicationReceiptDownloadUrl =
      `/payment/print/${encodeURIComponent(orderId)}?type=receipt&dl=1`;
    const stage = String(applicationInvoice.payment_stage || "").toUpperCase();
    const isAcceptancePayment = stage === "ACCEPTANCE";
    const isCompulsoryPayment = stage === "COMPULSORY";
    const continueUrl = isCompulsoryPayment
      ? "/applicant/payments/compulsory"
      : isAcceptancePayment
        ? "/applicant/payments/acceptance"
        : `/applicant/applications/${encodeURIComponent(applicationInvoice.application_slug)}/form`;

    return res.render("payment/result", {
      title: isCompulsoryPayment
        ? "Compulsory Fee Payment Successful"
        : isAcceptancePayment
          ? "Acceptance Fee Payment Successful"
          : "Application Payment Successful",
      user: null,
      allowedModules: new Set(),
      currentPath: req.path || "",
      modeTitle: isCompulsoryPayment
        ? "COMPULSORY FEE PAYMENT SUCCESSFUL"
        : isAcceptancePayment
          ? "ACCEPTANCE FEE PAYMENT SUCCESSFUL"
          : "APPLICATION PAYMENT SUCCESSFUL",
      viewUrl: applicationReceiptUrl,
      downloadUrl: applicationReceiptDownloadUrl,
      backUrl: continueUrl,
      backLabel: isCompulsoryPayment
        ? "Back to Compulsory Fee"
        : isAcceptancePayment
          ? "Back to Acceptance Fee"
          : "Continue Application",
    });
  }

  const kind = paid ? "receipt" : "invoice";
  const viewUrl = `/payment/print/${encodeURIComponent(orderId)}?type=${kind}&dl=0`;
  const downloadUrl = `/payment/print/${encodeURIComponent(orderId)}?type=${kind}&dl=1`;
  const sessionUser = req.session?.publicUser || null;

  return res.render("payment/result", {
    title: paid ? "Payment Successful" : "Payment Pending",
    user: null,
    allowedModules: new Set(),
    currentPath: req.path || "",
    modeTitle: paid ? "PAYMENT SUCCESSFUL" : "PAYMENT PENDING",
    viewUrl,
    downloadUrl,
    backUrl: sessionUser?.role === "student" ? "/student/dashboard" : "/",
    backLabel: sessionUser?.role === "student" ? "Back to Dashboard" : "Back to Home",
  });
}

export async function credoCallback(req, res) {
  try {
    const params = { ...(req.query || {}), ...(req.body || {}) };
    let transRef = String(
      params.transRef || params.credoReference || params.transactionReference || "",
    ).trim();
    let orderId = String(
      params.orderId || params.orderID || params.businessRef || params.reference || "",
    ).trim();

    let invoice = null;
    if (transRef) {
      const [rows] = await db.query(
        `SELECT order_id, gateway_reference, amount, portal_charge FROM payment_invoices
          WHERE payment_gateway='CREDO' AND gateway_reference=? LIMIT 1`,
        [transRef],
      );
      invoice = rows?.[0] || null;
      orderId = orderId || invoice?.order_id || "";
    }

    if (!invoice && orderId) {
      const [rows] = await db.query(
        `SELECT order_id, gateway_reference, amount, portal_charge FROM payment_invoices WHERE order_id=? LIMIT 1`,
        [orderId],
      );
      invoice = rows?.[0] || null;
      transRef = transRef || String(invoice?.gateway_reference || "").trim();
    }

    if (!orderId || !transRef) return res.status(400).send("Missing Credo transaction reference.");

    const status = await credo.verifyTransaction(transRef);
    const data = credo.verificationData(status);
    const expectedAmount = invoice
      ? Math.round((Number(invoice.amount || 0) + Number(invoice.portal_charge || 0)) * 100)
      : null;
    const returnedAmount = Number(data?.transAmount);
    const referenceMatches = !data?.businessRef || String(data.businessRef) === String(orderId);
    const amountMatches = expectedAmount == null || returnedAmount === expectedAmount;
    const paid = credo.isSuccessful(status) && referenceMatches && amountMatches;

    if (paid) {
      await svc.markPaid(String(orderId), {
        gateway: "CREDO",
        credo: status,
        gateway_reference: transRef,
      });
    }

    return renderGatewayResult(req, res, orderId, paid);
  } catch (error) {
    console.error("[credoCallback]", error);
    return res.status(500).send("Credo payment verification failed.");
  }
}

export async function remitaCallback(req, res) {
  try {
    const params = { ...(req.query || {}), ...(req.body || {}) };

    let orderId =
      params.orderId ||
      params.orderID ||
      params.orderid ||
      params.orderRef ||
      params.reference ||
      params.transRef ||
      "";

    let rrr = String(params.rrr || params.RRR || "")
      .trim()
      .replace(/[-\s]/g, "");

    if (!orderId && rrr) {
      const [rows] = await db.query(
        `SELECT order_id FROM payment_invoices WHERE rrr=? LIMIT 1`,
        [rrr],
      );
      orderId = rows?.[0]?.order_id || "";
    }

    if (!orderId) return res.status(400).send("Missing orderId");

    const status = rrr
      ? await remita.verifyByRRR(rrr)
      : await remita.verifyByOrderId(String(orderId));

    const code = (
      status?.status ||
      status?.responseCode ||
      status?.message ||
      status?.statuscode ||
      ""
    ).toString();
    const msg = (
      status?.statusMessage ||
      status?.statusmessage ||
      status?.responseMessage ||
      ""
    ).toString();
    const paid =
      /(^00$)|(^01$)/.test(code) ||
      /success|approved/i.test(code) ||
      /success|approved/i.test(msg);

    if (paid) {
      await svc.markPaid(String(orderId), {
        remita: status,
        rrr: rrr || undefined,
      });

      const applicationInvoice =
        await getApplicationInvoiceContext(String(orderId));

      if (applicationInvoice) {
        const applicationReceiptUrl =
          `/payment/print/${encodeURIComponent(
            orderId,
          )}?type=receipt&dl=0`;

        const applicationReceiptDownloadUrl =
          `/payment/print/${encodeURIComponent(
            orderId,
          )}?type=receipt&dl=1`;

        const isAcceptancePayment =
          String(
            applicationInvoice.payment_stage || "",
          ).toUpperCase() === "ACCEPTANCE";
        const isCompulsoryPayment=String(applicationInvoice.payment_stage||'').toUpperCase()==='COMPULSORY';

        const continueUrl = isCompulsoryPayment?'/applicant/payments/compulsory':isAcceptancePayment
          ? "/applicant/payments/acceptance"
          : `/applicant/applications/${encodeURIComponent(
              applicationInvoice.application_slug,
            )}/form`;

        return res.render("payment/result", {
          title: isCompulsoryPayment?'Compulsory Fee Payment Successful':isAcceptancePayment
            ? "Acceptance Fee Payment Successful"
            : "Application Payment Successful",

          user: null,
          allowedModules: new Set(),
          currentPath: req.path || "",

          modeTitle: isCompulsoryPayment?'COMPULSORY FEE PAYMENT SUCCESSFUL':isAcceptancePayment
            ? "ACCEPTANCE FEE PAYMENT SUCCESSFUL"
            : "APPLICATION PAYMENT SUCCESSFUL",
          viewUrl: applicationReceiptUrl,
          downloadUrl:
            applicationReceiptDownloadUrl,
          backUrl: continueUrl,
          backLabel: isCompulsoryPayment?'Back to Compulsory Fee':isAcceptancePayment
            ? "Back to Acceptance Fee"
            : "Continue Application",
        });
      }
    }

    const kind = paid ? "receipt" : "invoice";
    const viewUrl = `/payment/print/${encodeURIComponent(orderId)}?type=${kind}&dl=0`;
    const downloadUrl = `/payment/print/${encodeURIComponent(orderId)}?type=${kind}&dl=1`;

    const sessionUser = req.session?.publicUser || null;
    const backUrl =
      sessionUser?.role === "student" ? "/student/dashboard" : "/";
    const backLabel =
      sessionUser?.role === "student" ? "Back to Dashboard" : "Back to Home";

    return res.render("payment/result", {
      title: paid ? "Payment Successful" : "Payment Pending",

      // prevent shared layout/sidebar crash on payment pages
      user: null,
      allowedModules: new Set(),
      currentPath: req.path || "",

      modeTitle: paid ? "PAYMENT SUCCESSFUL" : "PAYMENT PENDING",
      viewUrl,
      downloadUrl,
      backUrl,
      backLabel,
    });
  } catch (e) {
    console.error("[remitaCallback]", e);
    res.status(500).send("Payment verification failed.");
  }
}

export async function forwardToRemita(req, res) {
  try {
    const rrr = String(req.params.rrr || "")
      .trim()
      .replace(/[-\s]/g, "");
    const orderId = String(req.query.order || "").trim();
    if (!rrr) return res.status(400).send("Missing RRR.");

    const { scriptUrl, publicKey, mode } = getInlineConfig();
    if (!publicKey) {
      return res
        .status(500)
        .send(
          "Remita Inline public key is missing. Set REMITA_TEST_INLINE_PUBLIC_KEY or REMITA_LIVE_INLINE_PUBLIC_KEY in .env",
        );
    }

    const callbackUrl = `/payment/remita/callback?orderId=${encodeURIComponent(orderId)}&rrr=${encodeURIComponent(rrr)}`;

    const html = `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Opening Remita Payment…</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Ubuntu,Cantarell,"Helvetica Neue",Arial,sans-serif;background:#f5f7fb}
    .card{max-width:560px;margin:8vh auto;padding:28px 26px;border-radius:14px;background:#fff;box-shadow:0 18px 60px rgba(0,0,0,.12)}
    .btn{display:inline-flex;align-items:center;justify-content:center;background:#2563eb;color:#fff;padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:700;border:0;cursor:pointer}
    .muted{color:#64748b;font-size:14px;margin-top:6px}
    code{background:#f1f5f9;padding:2px 6px;border-radius:6px}
    .row{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
    .btn-alt{background:#e5e7eb;color:#111}
    .err{display:none;margin-top:16px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:12px;border-radius:10px}
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 6px">Opening Remita Payment…</h2>
    <div class="muted">RRR: <code>${rrr}</code></div>
    <div class="muted">Mode: <code>${mode}</code></div>
    <p class="muted">If the payment window does not open automatically, click the button below.</p>

    <div class="row">
      <button id="openInlineBtn" class="btn" type="button">Continue to Payment</button>
      <a class="btn btn-alt" href="/payment/reprint">Validate / Reprint</a>
    </div>

    <div id="errBox" class="err"></div>
  </div>

  <script src="${scriptUrl}"></script>
  <script>
    (function(){
      var rrr = ${JSON.stringify(rrr)};
      var callbackUrl = ${JSON.stringify(callbackUrl)};
      var publicKey = ${JSON.stringify(publicKey)};
      var errBox = document.getElementById('errBox');
      var btn = document.getElementById('openInlineBtn');

      function showErr(msg){
        errBox.style.display = 'block';
        errBox.textContent = msg || 'Unable to open Remita payment window.';
      }

      function openInline(){
        try {
          if (typeof RmPaymentEngine === 'undefined' || !RmPaymentEngine.init) {
            showErr('Remita inline script did not load.');
            return;
          }

          var inlineTransactionId =
            'PAY-' +
            Date.now() +
            '-' +
            Math.random()
              .toString(36)
              .slice(2, 10)
              .toUpperCase();

          var paymentEngine = RmPaymentEngine.init({
            key: publicKey,
            transactionId: inlineTransactionId,
            processRrr: true,
            extendedData: {
              customFields: [
                { name: 'rrr', value: rrr }
              ]
            },
            onSuccess: function () {
              window.location.assign(callbackUrl);
            },
            onError: function (response) {
              console.error('Remita inline error:', response);
              showErr('Payment could not be completed. You can retry or validate the RRR later.');
            },
            onClose: function () {
              console.log('Remita inline closed');
            }
          });

          paymentEngine.showPaymentWidget();
        } catch (e) {
          console.error(e);
          showErr(e && e.message ? e.message : 'Unable to open Remita payment window.');
        }
      }

      btn.addEventListener('click', openInline);
      setTimeout(openInline, 350);
    })();
  </script>
</body>
</html>`.trim();

    res.status(200).type("html").send(html);
  } catch (e) {
    console.error("[forwardToRemita]", e);
    return res.status(500).send("Failed to open Remita payment.");
  }
}
