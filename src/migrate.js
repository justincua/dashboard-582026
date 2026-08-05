import { migrate, pool } from './db.js';

try {
  await migrate();
  console.log('Migrations hoàn tất.');
} finally {
  await pool.end();
}
