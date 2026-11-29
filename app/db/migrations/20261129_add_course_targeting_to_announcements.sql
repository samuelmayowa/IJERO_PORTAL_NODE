ALTER TABLE portal_announcements
  ADD COLUMN course_assignment_id INT NULL AFTER programme_id,
  ADD COLUMN student_level VARCHAR(40) NULL AFTER course_assignment_id,
  ADD INDEX idx_announcement_course (course_assignment_id);
