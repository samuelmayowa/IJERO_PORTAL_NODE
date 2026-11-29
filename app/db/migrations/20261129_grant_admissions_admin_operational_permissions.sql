-- Give the designated admissions administrator only the two additional
-- operational capabilities requested, without granting a full admin role.
INSERT INTO staff_permission_overrides
  (staff_id, permission_key, allowed, granted_by)
SELECT s.id, permission_key, 1, NULL
FROM staff s
JOIN (
  SELECT 'payments.manage' permission_key
  UNION ALL
  SELECT 'attendance.manage'
) requested_permissions
WHERE LOWER(s.email) = 'adminssions@ekscotech.edu.ng'
   OR LOWER(s.username) = 'admissions'
ON DUPLICATE KEY UPDATE
  allowed = VALUES(allowed),
  updated_at = CURRENT_TIMESTAMP;
