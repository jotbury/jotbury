// Preloaded (node --import) by the "test" script of this package, and by nothing else: passwords of test accounts are
// hashed with little work. The app hashes with 64 MB on four threads, on purpose; the tests sign up about 1,800 accounts,
// so on the small staging machine that was minutes of waiting that prove nothing. Checking a password takes its cost from
// the stored hash, so it follows. The app's own cost is checked in test/password-cost.test.ts.
import argon2 from 'argon2';

if (process.env.NODE_ENV !== 'test') throw new Error('cheap-passwords.mjs is for tests only');

const hash = argon2.hash;
argon2.hash = (plain, options) => hash(plain, { ...options, memoryCost: 1024, timeCost: 2, parallelism: 1 });
