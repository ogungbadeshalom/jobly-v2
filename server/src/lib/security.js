import bcrypt from "bcryptjs";

// Pure-JS password hashing — zero native modules, so the identical server
// package runs on Windows AND Linux (the @node-rs/argon2 native binary was
// Linux-only and would have broken login on Windows, found 2026-12-04).
// Existing argon2 hashes (dev DBs only) are reset on migration to this.

export async function hashPassword(password) {
  return bcrypt.hashSync(password, 10);
}

export async function verifyPassword(hashedPassword, password) {
  try {
    return bcrypt.compareSync(password, hashedPassword);
  } catch {
    return false;
  }
}
