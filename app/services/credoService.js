// Credo hosted checkout integration.
// Credo amounts are sent in the lowest currency unit (kobo for NGN).
import fetch from "node-fetch";
import "../core/env.js";

function config() {
  const mode = String(process.env.CREDO_MODE || "test").trim().toLowerCase();
  const live = mode === "live";
  return {
    mode: live ? "live" : "test",
    baseUrl: String(
      process.env[live ? "CREDO_LIVE_API_URL" : "CREDO_TEST_API_URL"] ||
        (live ? "https://api.credocentral.com" : "https://api.credodemo.com"),
    ).replace(/\/+$/, ""),
    publicKey: String(
      process.env[live ? "CREDO_LIVE_PUBLIC_KEY" : "CREDO_TEST_PUBLIC_KEY"] ||
        "",
    ).trim(),
    secretKey: String(
      process.env[live ? "CREDO_LIVE_SECRET_KEY" : "CREDO_TEST_SECRET_KEY"] ||
        "",
    ).trim(),
  };
}

function clean(value) {
  return String(value == null ? "" : value).trim();
}

function amountInKobo(amount) {
  const naira = Number(amount);
  if (!Number.isFinite(naira) || naira <= 0) {
    throw new Error("Credo payment amount must be greater than zero.");
  }
  return Math.round(naira * 100);
}

async function readJson(response) {
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text };
  }
  return { status: response.status, data, text };
}

function responseData(payload) {
  return payload?.data || payload?.response?.data || {};
}

export function isConfigured() {
  const current = config();
  return Boolean(current.baseUrl && current.publicKey && current.secretKey);
}

export async function initializePayment({
  reference,
  amount,
  email,
  phone,
  fullName,
  description,
  callbackUrl,
}) {
  const current = config();
  if (!current.publicKey) {
    throw new Error(
      `Credo ${current.mode} public key is not configured. Set CREDO_${current.mode === "live" ? "LIVE" : "TEST"}_PUBLIC_KEY in .env.`,
    );
  }

  const nameParts = clean(fullName).split(/\s+/).filter(Boolean);
  const payload = {
    amount: amountInKobo(amount),
    email: clean(email) || "no-reply@example.com",
    currency: "NGN",
    bearer: 0,
    channels: ["CARD", "BANK", "USSD"],
    initializeAccount: 0,
    reference: clean(reference),
    callbackUrl: clean(callbackUrl),
    customerPhoneNumber: clean(phone),
    customerFirstName: nameParts[0] || "Portal",
    customerLastName: nameParts.slice(1).join(" ") || "Payer",
    narration: clean(description) || "Portal payment",
    metadata: {
      order_id: clean(reference),
    },
  };

  const response = await fetch(`${current.baseUrl}/transaction/initialize`, {
    method: "POST",
    headers: {
      Authorization: current.publicKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  const result = await readJson(response);
  const data = responseData(result.data);
  const authorizationUrl = clean(
    data.authorizationUrl || data.authorization_url || data.checkoutUrl,
  );
  const credoReference = clean(
    data.credoReference || data.transRef || data.reference,
  );

  if (!response.ok || !authorizationUrl || !credoReference) {
    const message =
      result.data?.message || result.data?.error || result.text || "Invalid response";
    throw new Error(`Credo initialization failed (HTTP ${result.status}): ${message}`);
  }

  return {
    authorizationUrl,
    credoReference,
    raw: result.data,
  };
}

export async function verifyTransaction(transRef) {
  const current = config();
  if (!current.secretKey) {
    throw new Error(
      `Credo ${current.mode} secret key is not configured. Set CREDO_${current.mode === "live" ? "LIVE" : "TEST"}_SECRET_KEY in .env.`,
    );
  }

  const reference = encodeURIComponent(clean(transRef));
  if (!reference) throw new Error("Credo transaction reference is required.");

  const response = await fetch(
    `${current.baseUrl}/transaction/${reference}/verify`,
    {
      headers: {
        Authorization: current.secretKey,
        Accept: "application/json",
      },
    },
  );
  const result = await readJson(response);
  if (!response.ok) {
    const message =
      result.data?.message || result.data?.error || result.text || "Invalid response";
    throw new Error(`Credo verification failed (HTTP ${result.status}): ${message}`);
  }
  return result.data;
}

export function verificationData(payload) {
  return responseData(payload);
}

export function isSuccessful(payload) {
  const data = verificationData(payload);
  return Number(data?.status) === 0;
}
