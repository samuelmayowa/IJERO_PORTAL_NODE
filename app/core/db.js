// app/core/db.js
// MySQL pool (both named and default export so all imports work)

import mysql from 'mysql2/promise';
import 'dotenv/config';

// Store no data differently; only interpret and compare portal dates in WAT.
// Nigeria remains UTC+1 throughout the year (no daylight-saving changes).
export const PORTAL_TIME_ZONE = process.env.PORTAL_TIME_ZONE || 'Africa/Lagos';
export const PORTAL_DB_TIME_ZONE = process.env.PORTAL_DB_TIME_ZONE || '+01:00';
process.env.TZ = PORTAL_TIME_ZONE;

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'ijero_node',
  timezone: PORTAL_DB_TIME_ZONE,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL || 10),
  queueLimit: 0,
});

// MySQL's NOW(), CURRENT_DATE and CURRENT_TIME use the connection timezone.
// Setting it per pooled connection keeps scheduling and attendance windows in
// sync with the Node process without changing any stored timestamp values.
pool.on('connection', (connection) => {
  connection.query('SET time_zone = ?', [PORTAL_DB_TIME_ZONE], (error) => {
    if (error) console.error('Unable to set portal database timezone:', error.message);
  });
});

// Export both ways so callers can do either:
//   import { pool } from '../core/db.js'
//   import pool from '../core/db.js'
export { pool };
export default pool;
