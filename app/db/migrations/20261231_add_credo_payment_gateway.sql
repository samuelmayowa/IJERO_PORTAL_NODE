ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS payment_gateway VARCHAR(32) NULL AFTER method;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS gateway_reference VARCHAR(160) NULL AFTER rrr;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS gateway_authorization_url TEXT NULL AFTER gateway_reference;

CREATE INDEX idx_payment_invoice_gateway_reference
  ON payment_invoices (payment_gateway, gateway_reference);
