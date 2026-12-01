ALTER TABLE tuition_late_fee_rules
  ADD COLUMN countdown_type ENUM('SCHOOL_FEES','COURSE_REGISTRATION') NOT NULL DEFAULT 'SCHOOL_FEES' AFTER title,
  ADD COLUMN details_text TEXT NULL AFTER notice_message,
  ADD COLUMN penalty_text TEXT NULL AFTER details_text,
  ADD COLUMN show_countdown TINYINT(1) NOT NULL DEFAULT 0 AFTER penalty_text;
