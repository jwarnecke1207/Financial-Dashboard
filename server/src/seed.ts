import crypto from "crypto";
import { db } from "./db";
import { hashPassword } from "./auth";
import { UserRow } from "./types";

const existing = db.prepare("SELECT id FROM users WHERE username = ?").get("admin") as
  | Pick<UserRow, "id">
  | undefined;

if (existing) {
  console.log("Admin account already exists (username: admin). Skipping seed.");
  process.exit(0);
}

const tempPassword = crypto.randomBytes(6).toString("base64url");
const passwordHash = hashPassword(tempPassword);

db.prepare(
  `INSERT INTO users (name, username, password_hash, role, active) VALUES (?, ?, ?, 'admin', 1)`
).run("Admin", "admin", passwordHash);

console.log("Created admin account:");
console.log("  username: admin");
console.log(`  password: ${tempPassword}`);
console.log("There is no self-service password change yet — use PATCH /users/:id as admin to set a new one.");
