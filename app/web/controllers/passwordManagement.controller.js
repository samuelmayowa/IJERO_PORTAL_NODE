import bcrypt from "bcryptjs";
import { pool } from "../../core/db.js";
import { writeAudit } from "../../services/auditService.js";
import {
  canManageProtectedPassword,
  protectedRoleSql,
} from "../../core/password-policy.js";

const clean=value=>String(value??"").trim();
const id=value=>Number.parseInt(value,10)||0;
const allowedTypes=new Set(["staff","student","applicant"]);
const typeOf=req=>allowedTypes.has(clean(req.params.type||req.query.type).toLowerCase())?clean(req.params.type||req.query.type).toLowerCase():"student";

async function users(type,q,page,pageSize=25,actor=null){
  const offset=(page-1)*pageSize,term=`%${q}%`;
  if(type==="staff"){
    const filters=q?[`(s.staff_no LIKE ? OR s.username LIKE ? OR s.email LIKE ? OR s.phone LIKE ? OR s.full_name LIKE ?)`]:[];
    const params=q?[term,term,term,term,term]:[];
    if(!canManageProtectedPassword(actor))filters.push(`NOT EXISTS (SELECT 1 FROM user_roles pur JOIN roles pr ON pr.id=pur.role_id WHERE pur.user_id=s.id AND ${protectedRoleSql('pr')})`);
    const where=filters.length?`WHERE ${filters.join(' AND ')}`:"";
    const [[count],[rows]]=await Promise.all([pool.query(`SELECT COUNT(*) total FROM staff s ${where}`,params),pool.query(`SELECT s.id,s.staff_no identifier,s.full_name name,COALESCE(s.email,s.username) email,s.phone,s.status FROM staff s ${where} ORDER BY s.full_name LIMIT ? OFFSET ?`,[...params,pageSize,offset])]);return {rows,total:Number(count[0]?.total||0)};
  }
  const where=[`pu.role=?`],params=[type];if(q){where.push(`(pu.matric_number LIKE ? OR pu.username LIKE ? OR pu.phone LIKE ? OR CONCAT_WS(' ',pu.first_name,pu.middle_name,pu.last_name) LIKE ?)`);params.push(term,term,term,term)}
  const clause=`WHERE ${where.join(" AND ")}`;const [[count],[rows]]=await Promise.all([pool.query(`SELECT COUNT(*) total FROM public_users pu ${clause}`,params),pool.query(`SELECT pu.id,COALESCE(pu.matric_number,'') identifier,CONCAT_WS(' ',pu.first_name,pu.middle_name,pu.last_name) name,pu.username email,pu.phone,pu.status FROM public_users pu ${clause} ORDER BY pu.last_name,pu.first_name LIMIT ? OFFSET ?`,[...params,pageSize,offset])]);return {rows,total:Number(count[0]?.total||0)};
}

async function targetIsProtected(userId) {
  const [[row]] = await pool.query(`
    SELECT EXISTS(
      SELECT 1
        FROM user_roles ur
        JOIN roles r ON r.id=ur.role_id
       WHERE ur.user_id=? AND ${protectedRoleSql('r')}
    ) AS protected_target`, [userId]);
  return Boolean(row?.protected_target);
}

async function assertTargetAllowed(req, userId) {
  if (await targetIsProtected(userId) && !canManageProtectedPassword(req.user || req.session?.user || req.session?.staff)) {
    throw new Error("ICT support cannot reset or change privileged staff passwords.");
  }
}

export async function page(req,res,next){try{const type=typeOf(req),q=clean(req.query.q).slice(0,100),page=Math.max(1,id(req.query.page)||1),result=await users(type,q,page,25,req.user||req.session?.user||req.session?.staff);res.render("pages/staff/password-management",{layout:"layouts/adminlte",title:`${type[0].toUpperCase()+type.slice(1)} Passwords`,pageTitle:"Manage Passwords",type,q,page,totalPages:Math.max(1,Math.ceil(result.total/25)),rows:result.rows});}catch(error){next(error)}}

export async function reset(req,res){
  const type=typeOf(req),userId=id(req.params.id);
  try{if(!userId)throw new Error("User not found.");if(type==="staff")await assertTargetAllowed(req,userId);const hash=await bcrypt.hash("College1",10);const table=type==="staff"?"staff":"public_users";const roleClause=type==="staff"?"":" AND role=?";const params=type==="staff"?[hash,userId]:[hash,userId,type];const [result]=await pool.query(`UPDATE ${table} SET password_hash=? WHERE id=?${roleClause} LIMIT 1`,params);if(!result.affectedRows)throw new Error("User not found.");await writeAudit(null,req,{action:"PASSWORD_RESET_TO_DEFAULT",entityType:type,entityId:userId,newValues:{reset:true}});req.flash("success","Password has been reset to College1.");}catch(error){req.flash("error",error.message||"Password could not be reset.");}res.redirect(req.get("referer")||`/staff/password/${type}`);
}

export async function change(req,res){
  const type=typeOf(req),userId=id(req.params.id),password=String(req.body.password||''),confirmPassword=String(req.body.confirm_password||'');
  try{
    if(!userId)throw new Error("User not found.");
    if(password.length<8)throw new Error("Password must contain at least 8 characters.");
    if(password.length>128)throw new Error("Password cannot exceed 128 characters.");
    if(password!==confirmPassword)throw new Error("The password confirmation does not match.");
    if(type==="staff")await assertTargetAllowed(req,userId);
    const hash=await bcrypt.hash(password,10),table=type==="staff"?"staff":"public_users",roleClause=type==="staff"?"":" AND role=?",params=type==="staff"?[hash,userId]:[hash,userId,type];
    const [result]=await pool.query(`UPDATE ${table} SET password_hash=? WHERE id=?${roleClause} LIMIT 1`,params);
    if(!result.affectedRows)throw new Error("User not found.");
    await writeAudit(null,req,{action:"PASSWORD_CHANGED_BY_ADMIN",entityType:type,entityId:userId,newValues:{changed:true}});
    req.flash("success","Custom password updated successfully.");
  }catch(error){req.flash("error",error.message||"Password could not be updated.");}
  res.redirect(`/staff/password/${type}`);
}

export async function detailsPage(req,res,next){
  try{const type=typeOf(req),q=clean(req.query.q).slice(0,100),page=Math.max(1,id(req.query.page)||1),editId=id(req.query.edit),actor=req.user||req.session?.user||req.session?.staff,result=await users(type,q,page,25,actor);let editing=null;if(editId){if(type==="staff"){if(await targetIsProtected(editId)&&!canManageProtectedPassword(actor))return res.status(403).render('pages/denied',{title:'Access Denied',pageTitle:'ACCESS DENIED',reason:'ICT support cannot edit privileged staff accounts.',homeHref:'/staff/password/staff'});[[editing]]=await pool.query(`SELECT id,staff_no,full_name,first_name,middle_name,last_name,username,email,phone,status,school_id,department_id FROM staff WHERE id=?`,[editId]);}else [[editing]]=await pool.query(`SELECT id,role,first_name,middle_name,last_name,dob,gender,state_of_origin,lga,phone,address,username email,matric_number,status FROM public_users WHERE id=? AND role=?`,[editId,type]);}res.render("pages/staff/edit-user-details",{layout:"layouts/adminlte",title:"Edit User Details",pageTitle:"Edit User Details",type,q,page,totalPages:Math.max(1,Math.ceil(result.total/25)),rows:result.rows,editing});
  }catch(error){next(error)}
}

export async function updateDetails(req,res){
  const type=typeOf(req),userId=id(req.params.id),connection=await pool.getConnection();
  try{if(type==="staff"&&await targetIsProtected(userId)&&!canManageProtectedPassword(req.user||req.session?.user||req.session?.staff))throw new Error("ICT support cannot edit privileged staff accounts.");await connection.beginTransaction();const first=clean(req.body.first_name),last=clean(req.body.last_name),middle=clean(req.body.middle_name),email=clean(req.body.email).toLowerCase();if(!first||!last||!email)throw new Error("First name, surname and email are required.");if(type==="staff"){const [[before]]=await connection.query(`SELECT * FROM staff WHERE id=? FOR UPDATE`,[userId]);if(!before)throw new Error("Staff record not found.");await connection.query(`UPDATE staff SET first_name=?,middle_name=?,last_name=?,full_name=?,email=?,username=?,phone=?,status=? WHERE id=?`,[first,middle||null,last,[first,middle,last].filter(Boolean).join(' '),email,email,clean(req.body.phone)||null,clean(req.body.status)==="INACTIVE"?"INACTIVE":"ACTIVE",userId]);await writeAudit(connection,req,{action:"STAFF_BIODATA_UPDATED",entityType:"staff",entityId:userId,oldValues:{email:before.email,phone:before.phone},newValues:{email,phone:req.body.phone}});}else{const [[before]]=await connection.query(`SELECT * FROM public_users WHERE id=? AND role=? FOR UPDATE`,[userId,type]);if(!before)throw new Error("Portal user not found.");const [[duplicate]]=await connection.query(`SELECT id FROM public_users WHERE username=? AND id<>? LIMIT 1`,[email,userId]);if(duplicate)throw new Error("That email belongs to another portal account.");await connection.query(`UPDATE public_users SET first_name=?,middle_name=?,last_name=?,username=?,phone=?,dob=?,gender=?,state_of_origin=?,lga=?,address=?,status=? WHERE id=? AND role=?`,[first,middle||null,last,email,clean(req.body.phone)||null,clean(req.body.dob)||null,clean(req.body.gender)||null,clean(req.body.state_of_origin)||null,clean(req.body.lga)||null,clean(req.body.address)||null,clean(req.body.status)==="INACTIVE"?"INACTIVE":"ACTIVE",userId,type]);await writeAudit(connection,req,{action:"PORTAL_BIODATA_UPDATED",entityType:type,entityId:userId,oldValues:{email:before.username,phone:before.phone},newValues:{email,phone:req.body.phone}});}await connection.commit();req.flash("success","Biodata updated successfully.");}catch(error){await connection.rollback();req.flash("error",error.message||"Biodata could not be updated.");}finally{connection.release()}res.redirect(`/staff/password/edit-details?type=${type}&edit=${userId}`);
}
