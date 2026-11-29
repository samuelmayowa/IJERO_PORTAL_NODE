ALTER TABLE student_attendance_records
  MODIFY status ENUM('PRESENT','LATE','ABSENT','EXCUSED') NOT NULL DEFAULT 'PRESENT',
  ADD COLUMN marked_by_staff_id INT(11) NULL AFTER status,
  ADD COLUMN mark_source ENUM('STUDENT','LECTURER') NOT NULL DEFAULT 'STUDENT' AFTER marked_by_staff_id,
  ADD COLUMN updated_at TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP AFTER created_at,
  ADD INDEX idx_attendance_marked_by (marked_by_staff_id);
