// Creates or replaces a CE service's client secret (SW-T33) and prints it ONCE.
//   node src/auth/set-service-secret.js ce-risk
//   node src/auth/set-service-secret.js ce-risk --disable
// Uses the same POSTGRES_* variables as server.js. Only the scrypt hash is stored. Replacing the secret or
// disabling the client bumps secret_version, so service tokens issued before stop working at once.
// Give the secret to the CE service through its environment as CE_CLIENT_ID + CE_CLIENT_SECRET, never commit it.
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { hashPassword } from "./passwords.js";
import { SERVICE_CLIENT_IDS } from "./service-clients.js";

const [clientId, flag] = process.argv.slice(2);
if (!SERVICE_CLIENT_IDS.includes(clientId) || (flag && flag !== "--disable")) {
  console.error(`Usage: node src/auth/set-service-secret.js <${SERVICE_CLIENT_IDS.join("|")}> [--disable]`);
  process.exit(1);
}
const pool = new Pool({
  host: process.env.POSTGRES_HOST,
  port: process.env.POSTGRES_PORT ? Number(process.env.POSTGRES_PORT) : undefined,
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});
if (flag === "--disable") {
  const { rowCount } = await pool.query(
    `UPDATE service_clients SET client_status = 'disabled', secret_version = secret_version + 1, updated_at = now()
     WHERE client_id = $1`,
    [clientId],
  );
  console.log(rowCount ? `${clientId} disabled.` : `${clientId} has no secret yet.`);
} else {
  const secret = randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO service_clients (client_id, secret_hash) VALUES ($1, $2)
     ON CONFLICT (client_id) DO UPDATE SET secret_hash = EXCLUDED.secret_hash, client_status = 'active',
       secret_version = service_clients.secret_version + 1, updated_at = now()`,
    [clientId, await hashPassword(secret)],
  );
  console.log(`New secret for ${clientId} (shown once, store it in the CE service's environment):\n${secret}`);
}
await pool.end();
