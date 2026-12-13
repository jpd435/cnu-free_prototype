/* ==========================================================================
   CNU FREE V2 — POSTGRES SCHEMA INITIALIZER & IDEMPOTENT ROSTER SEED
   (db/init.js)
   - Applies db/schema.sql idempotently.
   - Seeds the canonical 11 users, 146 schedule entries, and default groups
     from src/seed.js ONLY when the database has zero users.
   ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSeedState } from '../src/seed.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SCHEMA_SQL_PATH = path.join(__dirname, 'schema.sql');
export const SCHEMA_SQL = fs.readFileSync(SCHEMA_SQL_PATH, 'utf8');

const SCRYPT_KEYLEN = 64;

export function hashLegacySha256(password) {
  return crypto.createHash('sha256').update(String(password || '')).digest('hex');
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password || ''), salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function isLegacyPasswordHash(storedHash) {
  return typeof storedHash === 'string' && /^[a-f0-9]{64}$/i.test(storedHash);
}

export function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash) {
    return { valid: false, needsUpgrade: false };
  }
  const plain = String(password || '');

  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      return { valid: false, needsUpgrade: false };
    }
    const [, salt, expectedHex] = parts;
    if (!/^[a-f0-9]+$/i.test(expectedHex) || expectedHex.length % 2 !== 0) {
      return { valid: false, needsUpgrade: false };
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = crypto.scryptSync(plain, salt, expectedBuf.length);
    if (derivedBuf.length !== expectedBuf.length) {
      return { valid: false, needsUpgrade: false };
    }
    return {
      valid: crypto.timingSafeEqual(derivedBuf, expectedBuf),
      needsUpgrade: false
    };
  }

  if (isLegacyPasswordHash(storedHash)) {
    const legacyHex = hashLegacySha256(plain);
    const expectedBuf = Buffer.from(storedHash, 'hex');
    const actualBuf = Buffer.from(legacyHex, 'hex');
    const valid =
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(actualBuf, expectedBuf);
    return { valid, needsUpgrade: valid };
  }

  return { valid: false, needsUpgrade: false };
}

/**
 * Builds canonical seed records from src/seed.js (11 users + 146 schedule entries + groups).
 */
export function buildSeedRecords() {
  const seed = createSeedState();
  const defaultPasswordHash = hashPassword('password123');
  const users = [];
  const entries = [];

  const pushPerson = (person, email) => {
    users.push({
      id: person.id,
      username: person.username || person.id,
      email,
      passwordHash: defaultPasswordHash,
      googleSub: null,
      firstName: person.firstName || person.name || person.id,
      lastName: person.lastName || '',
      name: person.name || person.firstName || person.id,
      avatarClass: person.avatarClass || 'av-ink'
    });

    for (const e of person.entries || []) {
      const dayVal = typeof e.day === 'number' ? e.day : Array.isArray(e.days) && e.days.length ? e.days[0] : 0;
      const daysVal = Array.isArray(e.days) && e.days.length ? e.days : [dayVal];
      entries.push({
        id: e.id,
        userId: person.id,
        title: e.title || '',
        short: e.short || e.code || e.title || '',
        detail: e.detail !== undefined ? e.detail : e.room || '',
        day: dayVal,
        days: daysVal,
        start: Number(e.start),
        end: Number(e.end),
        kind: e.kind || 'class',
        source: e.source || 'seed',
        repeat: e.repeat || 'weekly',
        notes: e.notes || ''
      });
    }
  };

  pushPerson(seed.user, seed.user.email || `${seed.user.id}@cnu.edu.ph`);
  for (const friend of seed.friends || []) {
    pushPerson(friend, `${friend.id}@cnu.edu.ph`);
  }

  return {
    users,
    entries,
    groups: [...(seed.groups || [])]
  };
}

/**
 * Ensures all required tables and indexes exist in Postgres.
 */
export async function ensureSchema(poolOrClient) {
  await poolOrClient.query(SCHEMA_SQL);
}

/**
 * Idempotently populates an empty Postgres database with the canonical CNU Free roster.
 * Never overwrites existing user records or edits.
 */
export async function seedDatabaseIfEmpty(pool) {
  const client = typeof pool.connect === 'function' ? await pool.connect() : pool;
  const shouldRelease = client !== pool && typeof client.release === 'function';

  try {
    await ensureSchema(client);

    const countRes = await client.query('SELECT COUNT(*)::int AS count FROM users');
    const existingCount = Number(countRes?.rows?.[0]?.count || 0);
    if (existingCount > 0) {
      return { seeded: false, userCount: existingCount, entryCount: 0 };
    }

    const { users, entries, groups } = buildSeedRecords();

    await client.query('BEGIN');
    try {
      for (const u of users) {
        await client.query(
          `INSERT INTO users (id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO NOTHING`,
          [
            u.id,
            u.username,
            u.email,
            u.passwordHash,
            u.googleSub,
            u.firstName,
            u.lastName,
            u.name,
            u.avatarClass
          ]
        );
      }

      for (const e of entries) {
        await client.query(
          `INSERT INTO schedule_entries (id, user_id, title, short, detail, day, days, start_min, end_min, kind, source, repeat, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (id) DO NOTHING`,
          [
            e.id,
            e.userId,
            e.title,
            e.short,
            e.detail,
            e.day,
            JSON.stringify(e.days),
            e.start,
            e.end,
            e.kind,
            e.source,
            e.repeat,
            e.notes
          ]
        );
      }

      await client.query(
        `INSERT INTO app_meta (key, value)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO NOTHING`,
        ['default_groups', JSON.stringify(groups)]
      );

      await client.query(
        `INSERT INTO app_meta (key, value)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO NOTHING`,
        [
          'seed_roster_v1',
          JSON.stringify({
            seededAt: Date.now(),
            userCount: users.length,
            entryCount: entries.length
          })
        ]
      );

      await client.query('COMMIT');
      return { seeded: true, userCount: users.length, entryCount: entries.length };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_rollbackErr) {}
      throw err;
    }
  } finally {
    if (shouldRelease) {
      client.release();
    }
  }
}
