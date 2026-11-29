// Sets a user's password in PostgreSQL until POST /users exists (SW-T10).
//   node src/auth/set-password.js admin@example.com "a long password"
// Uses the same POSTGRES_* variables as server.js. Bumps token_version so old tokens stop working.
import { Pool } from "pg";
import { hashPassword } from "./passwords.js";
import { normalizeEmail } from "./service.js";

const [email, password] = process.argv.slice(2);
if (!email || !password || password.length < 8) {
  console.error('Usage: node src/auth/set-password.js <email> "<password, 8+ characters>"');
  process.exit(1);
}
const pool = new Pool({
  host: process.env.POSTGRES_HOST,
  port: process.env.POSTGRES_PORT ? Number(process.env.POSTGRES_PORT) : undefined,
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});
const { rowCount } = await pool.query(
  `UPDATE users SET password_hash = $2, token_version = token_version + 1, updated_at = now()
   WHERE email_normalized = $1`,
  [normalizeEmail(email), await hashPassword(password)],
);
await pool.end();
console.log(rowCount === 1 ? `Password set for ${email}.` : `No user with email ${email}.`);
process.exit(rowCount === 1 ? 0 : 1);
