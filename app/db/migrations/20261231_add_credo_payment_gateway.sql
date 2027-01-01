-- Compatible with MySQL/MariaDB versions that do not support
-- ALTER TABLE ... ADD COLUMN IF NOT EXISTS.
SET @portal_db = DATABASE();

SET @sql = IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = @portal_db
     AND table_name = 'payment_invoices'
     AND column_name = 'payment_gateway') = 0,
  'ALTER TABLE payment_invoices ADD COLUMN payment_gateway VARCHAR(32) NULL AFTER method',
  'SELECT 1'
);
PREPARE credo_stmt FROM @sql;
EXECUTE credo_stmt;
DEALLOCATE PREPARE credo_stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = @portal_db
     AND table_name = 'payment_invoices'
     AND column_name = 'gateway_reference') = 0,
  'ALTER TABLE payment_invoices ADD COLUMN gateway_reference VARCHAR(160) NULL AFTER rrr',
  'SELECT 1'
);
PREPARE credo_stmt FROM @sql;
EXECUTE credo_stmt;
DEALLOCATE PREPARE credo_stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = @portal_db
     AND table_name = 'payment_invoices'
     AND column_name = 'gateway_authorization_url') = 0,
  'ALTER TABLE payment_invoices ADD COLUMN gateway_authorization_url TEXT NULL AFTER gateway_reference',
  'SELECT 1'
);
PREPARE credo_stmt FROM @sql;
EXECUTE credo_stmt;
DEALLOCATE PREPARE credo_stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = @portal_db
     AND table_name = 'payment_invoices'
     AND index_name = 'idx_payment_invoice_gateway_reference') = 0,
  'CREATE INDEX idx_payment_invoice_gateway_reference ON payment_invoices (payment_gateway, gateway_reference)',
  'SELECT 1'
);
PREPARE credo_stmt FROM @sql;
EXECUTE credo_stmt;
DEALLOCATE PREPARE credo_stmt;
