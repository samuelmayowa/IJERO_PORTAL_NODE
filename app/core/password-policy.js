/**
 * Staff-password target policy.
 *
 * A password-management permission allows an operator to manage ordinary staff,
 * but it must not allow ICT support to manage privileged accounts.  Keep this
 * policy independent from the UI so direct POST/API calls are protected too.
 */
export const PROTECTED_PASSWORD_ROLES = Object.freeze([
  'admin',
  'administrator',
  'adminict',
  'superadmin',
  'bursary',
  'bursar',
  'registry',
  'registrary',
  'registrar',
  'auditor',
  'rector',
]);

export const ICT_SUPPORT_ROLES = Object.freeze([
  'ict',
  'ictsupport',
  'ict support',
]);

export const PRIVILEGED_PASSWORD_MANAGER_ROLES = Object.freeze([
  'admin',
  'administrator',
  'adminict',
  'superadmin',
]);

export function normalizeRole(role) {
  return String(role || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function actorRoles(actor) {
  return [...new Set([
    actor?.role,
    ...(Array.isArray(actor?.roles) ? actor.roles : []),
  ].map(normalizeRole).filter(Boolean))];
}

export function isIctSupportActor(actor) {
  return actorRoles(actor).some(role => ICT_SUPPORT_ROLES.includes(role));
}

export function isPrivilegedPasswordManager(actor) {
  return actorRoles(actor).some(role => PRIVILEGED_PASSWORD_MANAGER_ROLES.includes(role));
}

export function canManageProtectedPassword(actor) {
  return !isIctSupportActor(actor) || isPrivilegedPasswordManager(actor);
}

export function protectedRoleSql(alias = 'r') {
  const roles = PROTECTED_PASSWORD_ROLES.map(role => `'${role}'`).join(',');
  return `LOWER(REPLACE(REPLACE(TRIM(${alias}.name), '_', ' '), '-', ' ')) IN (${roles})`;
}
