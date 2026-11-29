import pool from '../../core/db.js';

const getStaff = req => req.session?.staff || req.session?.user || req.session?.account || req.user || null;
const asId = value => { const id = Number.parseInt(value, 10); return Number.isInteger(id) && id > 0 ? id : null; };

async function findOwnedLecture(staffId, lectureId) {
  const [[row]] = await pool.query(
    `SELECT lt.id, lt.lecture_date, lt.start_time, lt.end_time, lt.venue,
            ca.course_id, ca.session_id, ca.semester, c.code course_code,
            c.title course_title, s.name session_name,
            CASE WHEN lt.lecture_date < CURRENT_DATE OR
              (lt.lecture_date = CURRENT_DATE AND lt.start_time <= CURRENT_TIME) THEN 1 ELSE 0 END can_mark
       FROM lecture_times lt JOIN course_assignments ca ON ca.id=lt.course_assignment_id
       JOIN courses c ON c.id=ca.course_id JOIN sessions s ON s.id=ca.session_id
      WHERE lt.id=? AND ca.staff_id=? LIMIT 1`, [lectureId, staffId]);
  return row || null;
}

export async function page(req, res, next) {
  try {
    const staff = getStaff(req); if (!staff?.id) return res.redirect('/login');
    const [assignments] = await pool.query(
      `SELECT ca.id, ca.semester, ca.level, c.code, c.title, s.name session_name,
              lt.id lecture_time_id, lt.lecture_date, lt.start_time, lt.end_time, lt.venue
         FROM course_assignments ca JOIN courses c ON c.id=ca.course_id
         JOIN sessions s ON s.id=ca.session_id LEFT JOIN lecture_times lt ON lt.course_assignment_id=ca.id
        WHERE ca.staff_id=? ORDER BY lt.lecture_date DESC,c.code`, [staff.id]);
    const lectureId = asId(req.query.lecture_id);
    const lecture = lectureId ? await findOwnedLecture(staff.id, lectureId) : null;
    let students = [];
    if (lecture) [students] = await pool.query(
      `SELECT pu.id student_id,pu.matric_number,
              CONCAT_WS(' ',pu.first_name,pu.middle_name,pu.last_name) student_name,
              sp.school_id,sp.department_id,COALESCE(sar.status,'ABSENT') attendance_status,
              sar.mark_source,sar.check_in_at
         FROM student_course_regs scr JOIN public_users pu ON pu.id=scr.student_id
         LEFT JOIN student_profiles sp ON sp.user_id=pu.id
         LEFT JOIN student_attendance_records sar ON sar.student_id=pu.id AND sar.lecture_time_id=?
        WHERE scr.course_id=? AND scr.session_id=? AND scr.semester=? AND scr.status='SUBMITTED'
        ORDER BY pu.matric_number,pu.last_name,pu.first_name`,
      [lecture.id,lecture.course_id,lecture.session_id,lecture.semester]);
    const [venues] = await pool.query('SELECT id,name FROM lecture_venues ORDER BY name');
    res.locals.layout='layouts/adminlte';
    return res.render('student-attendance/course-attendance',{
      title:'Course Attendance',pageTitle:'Course Attendance',assignments,lecture,students,venues,csrfToken:req.csrfToken()
    });
  } catch (error) { next(error); }
}

export async function createSession(req,res,next) {
  try {
    const staff=getStaff(req); if(!staff?.id)return res.redirect('/login');
    const assignmentId=asId(req.body.assignment_id);
    const {lecture_date,start_time,end_time,venue}=req.body;
    if(!assignmentId||!lecture_date||!start_time||!end_time||!venue){req.flash('error','Course, date, time and venue are required.');return res.redirect('/staff/student-attendance/course');}
    if(start_time>=end_time){req.flash('error','Lecture end time must be later than its start time.');return res.redirect('/staff/student-attendance/course');}
    const [[assignment]]=await pool.query('SELECT id FROM course_assignments WHERE id=? AND staff_id=? LIMIT 1',[assignmentId,staff.id]);
    if(!assignment)return res.status(403).send('This course is not assigned to you.');
    await pool.query(`INSERT INTO lecture_times(course_assignment_id,lecture_date,start_time,end_time,venue,created_by)
      VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE lecture_date=VALUES(lecture_date),start_time=VALUES(start_time),
      end_time=VALUES(end_time),venue=VALUES(venue),updated_at=NOW()`,[assignmentId,lecture_date,start_time,end_time,venue,staff.id]);
    const [[row]]=await pool.query('SELECT id FROM lecture_times WHERE course_assignment_id=? LIMIT 1',[assignmentId]);
    req.flash('success','Attendance session is ready.');
    return res.redirect(`/staff/student-attendance/course?lecture_id=${row.id}`);
  } catch(error){next(error);}
}

export async function save(req,res,next) {
  const connection=await pool.getConnection();
  try {
    const staff=getStaff(req); if(!staff?.id)return res.redirect('/login');
    const lectureId=asId(req.body.lecture_time_id);
    const lecture=lectureId&&await findOwnedLecture(staff.id,lectureId);
    if(!lecture)return res.status(403).send('This attendance session does not belong to you.');
    if(!Number(lecture.can_mark)){
      req.flash('error','Attendance cannot be marked before the scheduled lecture starts.');
      return res.redirect(`/staff/student-attendance/course?lecture_id=${lecture.id}`);
    }
    const [registered]=await connection.query(`SELECT scr.student_id,sp.school_id,sp.department_id
      FROM student_course_regs scr LEFT JOIN student_profiles sp ON sp.user_id=scr.student_id
      WHERE scr.course_id=? AND scr.session_id=? AND scr.semester=? AND scr.status='SUBMITTED'`,
      [lecture.course_id,lecture.session_id,lecture.semester]);
    const allowed=new Set(['PRESENT','LATE','ABSENT','EXCUSED']); const posted=req.body.status||{};
    await connection.beginTransaction();
    for(const student of registered){
      const status=allowed.has(posted[student.student_id])?posted[student.student_id]:'ABSENT';
      await connection.query(`INSERT INTO student_attendance_records
        (student_id,lecture_time_id,course_id,session_id,semester,school_id,department_id,status,marked_by_staff_id,mark_source,check_in_at)
        VALUES(?,?,?,?,?,?,?,?,?,'LECTURER',NOW()) ON DUPLICATE KEY UPDATE status=VALUES(status),
        marked_by_staff_id=VALUES(marked_by_staff_id),mark_source='LECTURER',check_in_at=VALUES(check_in_at)`,
        [student.student_id,lecture.id,lecture.course_id,lecture.session_id,lecture.semester,student.school_id,student.department_id,status,staff.id]);
    }
    await connection.commit(); req.flash('success',`Attendance saved for ${registered.length} students.`);
    return res.redirect(`/staff/student-attendance/course?lecture_id=${lecture.id}`);
  } catch(error){await connection.rollback();next(error);} finally{connection.release();}
}
