import argon2 from 'argon2';

// argon2id — the design's password hashing choice (memory-hard, resists GPU/ASIC
// attacks). Parameters are argon2's defaults (tuned for ~0.2s at 1 GiB), which is
// appropriate; the design does not require custom tuning for P0.
export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false; // malformed hash → not a match
  }
}
