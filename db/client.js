/* ==========================================================================
   CNU FREE V2 — DATABASE ADAPTER LAYER (db/client.js)
   - Uses PostgreSQL (pg Pool with SSL) when process.env.DATABASE_URL is set.
   - Falls back to atomic local JSON file storage (data/db.json) ONLY when
     DATABASE_URL is unset (local offline/dev/test runs).
   - Server-only module: never imported by client bundles in src/.
   ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildSeedRecords, seedDatabaseIfEmpty, ensureSchema } from './init.js';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');
const DEFAULT_DB_FILE = path.join(DEFAULT_DATA_DIR, 'db.json');
function resolveDefaultDbFile() {
  return process.env.LOCAL_DB_FILE ? path.resolve(process.env.LOCAL_DB_FILE) : DEFAULT_DB_FILE;
}

function resolveLocalAutoSeed(autoSeed) {
  if (typeof autoSeed === 'boolean') return autoSeed;
  if (process.env.SEED_DEMO_ROSTER === 'true') return true;
  if (process.env.SEED_DEMO_ROSTER === 'false') return false;
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL) return false;
  return true;
}

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/* --------------------------------------------------------------------------
   Row Mappers (Postgres <-> App Domain Shapes)
   -------------------------------------------------------------------------- */
function mapUserRow(row, entries = []) {
  if (!row) return null;
  const firstName = row.first_name || row.name || row.username || row.id;
  const lastName = row.last_name || '';
  const name = row.name || (lastName ? `${firstName} ${lastName}` : firstName);
  const initials = ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();
  const user = {
    id: row.id,
    username: row.username,
    email: row.email || null,
    passwordHash: row.password_hash || null,
    googleSub: row.google_sub || null,
    authProvider: row.google_sub && !row.password_hash ? 'google' : 'password',
    firstName,
    lastName,
    name,
    initials,
    shortInitial: firstName[0].toUpperCase(),
    avatarClass: row.avatar_class || 'av-ink',
    createdAt: row.created_at || null,
    entries
  };
  return user;
}

function mapEntryRow(row) {
  const days = Array.isArray(row.days)
    ? row.days
    : typeof row.days === 'string'
    ? JSON.parse(row.days)
    : [row.day];
  const day = typeof row.day === 'number' ? row.day : days[0] ?? 0;
  const short = row.short || row.title || '';
  const detail = row.detail || '';
  return {
    id: row.id,
    ownerId: row.user_id,
    title: row.title || '',
    short,
    detail,
    code: short,
    room: detail,
    day,
    dayIndex: day,
    days,
    start: Number(row.start_min),
    end: Number(row.end_min),
    kind: row.kind || 'class',
    source: row.source || 'seed',
    repeat: row.repeat || 'weekly',
    notes: row.notes || ''
  };
}

function mapShareLinkRow(row) {
  if (!row) return null;
  return {
    id: row.token,
    token: row.token,
    ownerId: row.owner_id,
    audience: row.audience || 'free_busy',
    mode: row.mode || row.audience || 'free_busy',
    hoursStart: Number(row.hours_start ?? 540),
    hoursEnd: Number(row.hours_end ?? 1020),
    expiresAt: Number(row.expires_at),
    expiryDays: Number(row.expiry_days ?? 7),
    revoked: Boolean(row.revoked),
    createdAt: Number(row.created_at)
  };
}

function mapSessionRow(row) {
  if (!row) return null;
  return {
    token: row.token,
    userId: String(row.user_id || '').trim().toLowerCase(),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at)
  };
}

function normalizeEntryForStorage(entry, userId, fallbackIdx = 0) {
  const dayVal =
    typeof entry.day === 'number'
      ? entry.day
      : typeof entry.dayIndex === 'number'
      ? entry.dayIndex
      : Array.isArray(entry.days) && entry.days.length > 0
      ? Number(entry.days[0])
      : 0;
  const daysVal =
    Array.isArray(entry.days) && entry.days.length > 0
      ? entry.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      : [dayVal];
  const short = entry.short || entry.code || entry.title || '';
  const detail = entry.detail !== undefined ? entry.detail : entry.room || '';
  return {
    id: String(entry.id || `${userId}-entry-${fallbackIdx + 1}`),
    userId,
    title: String(entry.title || short || ''),
    short: String(short),
    detail: String(detail),
    day: dayVal,
    days: daysVal.length > 0 ? daysVal : [dayVal],
    start: Number(entry.start ?? entry.start_min ?? 540),
    end: Number(entry.end ?? entry.end_min ?? 600),
    kind: String(entry.kind || 'class'),
    source: String(entry.source || 'manual'),
    repeat: String(entry.repeat || 'weekly'),
    notes: String(entry.notes || '')
  };
}

/* --------------------------------------------------------------------------
   PostgreSQL Adapter
   -------------------------------------------------------------------------- */
export function normalizePostgresConnectionConfig(databaseUrl = '') {
  const raw = String(databaseUrl || '').trim();
  if (!raw) {
    return { connectionString: '', ssl: false };
  }

  let sslMode = '';
  let normalizedUrl = raw;

  try {
    const parsed = new URL(raw);
    sslMode = String(parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
    // Strip sslmode=require/prefer/verify-ca so pg-connection-string v2.7+ does not
    // override explicit ssl: { rejectUnauthorized: false } on Supabase Supavisor (6543).
    if (sslMode === 'require' || sslMode === 'prefer' || sslMode === 'verify-ca') {
      parsed.searchParams.delete('sslmode');
      normalizedUrl = parsed.toString();
    }
  } catch (_e) {
    if (/sslmode=disable/i.test(raw)) sslMode = 'disable';
    else if (/sslmode=verify-full/i.test(raw)) sslMode = 'verify-full';
  }

  if (sslMode === 'disable') {
    return { connectionString: normalizedUrl, ssl: false };
  }
  if (sslMode === 'verify-full') {
    return { connectionString: normalizedUrl, ssl: { rejectUnauthorized: true } };
  }
  return { connectionString: normalizedUrl, ssl: { rejectUnauthorized: false } };
}

export function createPostgresAdapter({
  databaseUrl = '',
  pool: providedPool = null,
  autoSeed = process.env.SEED_DEMO_ROSTER === 'true'
} = {}) {
  const { connectionString, ssl } = normalizePostgresConnectionConfig(databaseUrl);
  const pool =
    providedPool ||
    new Pool({
      connectionString,
      ssl,
      max: 5,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 10000
    });

  if (!providedPool && typeof pool.on === 'function') {
    pool.on('error', (err) => {
      console.error('[db] Idle Postgres client error:', err?.message || err);
    });
  }

  let _initPromise = null;

  async function ensureReady() {
    if (!_initPromise) {
      const init =
        autoSeed === true
          ? seedDatabaseIfEmpty(pool)
          : ensureSchema(pool).then(() => ({ seeded: false, userCount: 0, entryCount: 0 }));
      _initPromise = init.catch((err) => {
        _initPromise = null;
        throw err;
      });
    }
    return _initPromise;
  }

  async function fetchEntriesForUser(userId) {
    const res = await pool.query(
      `SELECT id, user_id, title, short, detail, day, days, start_min, end_min, kind, source, repeat, notes
       FROM schedule_entries
       WHERE user_id = $1
       ORDER BY day ASC, start_min ASC, id ASC`,
      [userId]
    );
    return (res.rows || []).map(mapEntryRow);
  }

  return {
    mode: 'postgres',
    pool,
    ensureReady,

    async getUserById(userId) {
      await ensureReady();
      const id = String(userId || '').trim().toLowerCase();
      if (!id) return null;
      const res = await pool.query(
        `SELECT id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class, created_at
         FROM users
         WHERE id = $1 OR LOWER(username) = $1
         LIMIT 1`,
        [id]
      );
      const row = res.rows?.[0];
      if (!row) return null;
      const entries = await fetchEntriesForUser(row.id);
      return mapUserRow(row, entries);
    },

    async findUserByLogin(query) {
      await ensureReady();
      const q = String(query || '').trim().toLowerCase().replace(/^@/, '');
      if (!q) return null;
      const res = await pool.query(
        `SELECT id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class, created_at
         FROM users
         WHERE LOWER(username) = $1 OR LOWER(email) = $1
         LIMIT 1`,
        [q]
      );
      const row = res.rows?.[0];
      if (!row) return null;
      const entries = await fetchEntriesForUser(row.id);
      return mapUserRow(row, entries);
    },

    async findUserByGoogleOrEmail(googleSub, email) {
      await ensureReady();
      const sub = String(googleSub || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const res = await pool.query(
        `SELECT id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class, created_at
         FROM users
         WHERE ($1 <> '' AND google_sub = $1) OR ($2 <> '' AND LOWER(email) = $2)
         LIMIT 1`,
        [sub, cleanEmail]
      );
      const row = res.rows?.[0];
      if (!row) return null;
      const entries = await fetchEntriesForUser(row.id);
      return mapUserRow(row, entries);
    },

    async createUser(userObj) {
      await ensureReady();
      const res = await pool.query(
        `INSERT INTO users (id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class, created_at`,
        [
          userObj.id,
          userObj.username,
          userObj.email || null,
          userObj.passwordHash || null,
          userObj.googleSub || null,
          userObj.firstName || userObj.name || userObj.username,
          userObj.lastName || '',
          userObj.name || userObj.firstName || userObj.username,
          userObj.avatarClass || 'av-ink'
        ]
      );
      return mapUserRow(res.rows[0], []);
    },

    async updateUser(userId, updates = {}) {
      await ensureReady();
      const id = String(userId || '').trim().toLowerCase();
      const res = await pool.query(
        `UPDATE users
         SET email = COALESCE($2, email),
             google_sub = COALESCE($3, google_sub),
             first_name = COALESCE($4, first_name),
             last_name = COALESCE($5, last_name),
             name = COALESCE($6, name),
             avatar_class = COALESCE($7, avatar_class),
             password_hash = COALESCE($8, password_hash)
         WHERE id = $1
         RETURNING id, username, email, password_hash, google_sub, first_name, last_name, name, avatar_class, created_at`,
        [
          id,
          updates.email ?? null,
          updates.googleSub ?? null,
          updates.firstName ?? null,
          updates.lastName ?? null,
          updates.name ?? null,
          updates.avatarClass ?? null,
          updates.passwordHash ?? null
        ]
      );
      const row = res.rows?.[0];
      if (!row) return null;
      const entries = await fetchEntriesForUser(row.id);
      return mapUserRow(row, entries);
    },

    async deleteUser(userId) {
      await ensureReady();
      const id = String(userId || '').trim().toLowerCase();
      const res = await pool.query('DELETE FROM users WHERE id = $1 RETURNING id', [id]);
      return { deleted: (res.rowCount || res.rows?.length || 0) > 0 };
    },

    async getScheduleEntries(userId) {
      await ensureReady();
      const id = String(userId || '').trim().toLowerCase();
      const userRes = await pool.query('SELECT id FROM users WHERE id = $1 LIMIT 1', [id]);
      if (!userRes.rows?.length) return null;
      return fetchEntriesForUser(id);
    },

    async replaceScheduleEntries(userId, entries = []) {
      await ensureReady();
      const id = String(userId || '').trim().toLowerCase();
      const client = typeof pool.connect === 'function' ? await pool.connect() : pool;
      const shouldRelease = client !== pool && typeof client.release === 'function';

      try {
        const userRes = await client.query('SELECT id FROM users WHERE id = $1 LIMIT 1', [id]);
        if (!userRes.rows?.length) {
          return { found: false, count: 0 };
        }

        await client.query('BEGIN');
        try {
          await client.query('DELETE FROM schedule_entries WHERE user_id = $1', [id]);
          for (let i = 0; i < entries.length; i += 1) {
            const norm = normalizeEntryForStorage(entries[i], id, i);
            await client.query(
              `INSERT INTO schedule_entries (id, user_id, title, short, detail, day, days, start_min, end_min, kind, source, repeat, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13)`,
              [
                norm.id,
                id,
                norm.title,
                norm.short,
                norm.detail,
                norm.day,
                JSON.stringify(norm.days),
                norm.start,
                norm.end,
                norm.kind,
                norm.source,
                norm.repeat,
                norm.notes
              ]
            );
          }
          await client.query('COMMIT');
          return { found: true, count: entries.length };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch (_e) {}
          throw err;
        }
      } finally {
        if (shouldRelease) {
          client.release();
        }
      }
    },

    async createShareLink(linkObj) {
      await ensureReady();
      const res = await pool.query(
        `INSERT INTO share_links (token, owner_id, audience, mode, hours_start, hours_end, expires_at, expiry_days, revoked, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (token) DO UPDATE SET
           audience = EXCLUDED.audience,
           mode = EXCLUDED.mode,
           hours_start = EXCLUDED.hours_start,
           hours_end = EXCLUDED.hours_end,
           expires_at = EXCLUDED.expires_at,
           expiry_days = EXCLUDED.expiry_days,
           revoked = EXCLUDED.revoked
         RETURNING token, owner_id, audience, mode, hours_start, hours_end, expires_at, expiry_days, revoked, created_at`,
        [
          linkObj.token,
          linkObj.ownerId,
          linkObj.audience || 'free_busy',
          linkObj.mode || linkObj.audience || 'free_busy',
          Number(linkObj.hoursStart ?? 540),
          Number(linkObj.hoursEnd ?? 1020),
          Number(linkObj.expiresAt),
          Number(linkObj.expiryDays ?? 7),
          Boolean(linkObj.revoked),
          Number(linkObj.createdAt || Date.now())
        ]
      );
      return mapShareLinkRow(res.rows[0]);
    },

    async getShareLinkByToken(token) {
      await ensureReady();
      const res = await pool.query(
        `SELECT token, owner_id, audience, mode, hours_start, hours_end, expires_at, expiry_days, revoked, created_at
         FROM share_links
         WHERE token = $1
         LIMIT 1`,
        [String(token || '')]
      );
      return mapShareLinkRow(res.rows?.[0]);
    },

    async revokeShareLink(token) {
      await ensureReady();
      const existing = await this.getShareLinkByToken(token);
      if (!existing) {
        return { found: false, alreadyRevoked: false, expired: false, link: null };
      }
      if (existing.revoked) {
        return { found: true, alreadyRevoked: true, expired: false, link: existing };
      }
      if (Date.now() > existing.expiresAt) {
        return { found: true, alreadyRevoked: false, expired: true, link: existing };
      }
      const res = await pool.query(
        `UPDATE share_links
         SET revoked = TRUE
         WHERE token = $1
         RETURNING token, owner_id, audience, mode, hours_start, hours_end, expires_at, expiry_days, revoked, created_at`,
        [existing.token]
      );
      return {
        found: true,
        alreadyRevoked: false,
        expired: false,
        link: mapShareLinkRow(res.rows?.[0] || { ...existing, revoked: true })
      };
    },

    async createSession(userId, { token = null, ttlMs = DEFAULT_SESSION_TTL_MS } = {}) {
      await ensureReady();
      const cleanUserId = String(userId || '').trim().toLowerCase();
      const sessionToken =
        typeof token === 'string' && token.trim()
          ? token.trim()
          : crypto.randomBytes(32).toString('hex');
      const createdAt = Date.now();
      const expiresAt = createdAt + Number(ttlMs || DEFAULT_SESSION_TTL_MS);
      const res = await pool.query(
        `INSERT INTO sessions (token, user_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (token) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           created_at = EXCLUDED.created_at,
           expires_at = EXCLUDED.expires_at
         RETURNING token, user_id, created_at, expires_at`,
        [sessionToken, cleanUserId, createdAt, expiresAt]
      );
      return mapSessionRow(
        res.rows?.[0] || {
          token: sessionToken,
          user_id: cleanUserId,
          created_at: createdAt,
          expires_at: expiresAt
        }
      );
    },

    async getSession(token) {
      await ensureReady();
      const cleanToken = String(token || '').trim();
      if (!cleanToken) return null;
      const res = await pool.query(
        `SELECT token, user_id, created_at, expires_at
         FROM sessions
         WHERE token = $1
         LIMIT 1`,
        [cleanToken]
      );
      const mapped = mapSessionRow(res.rows?.[0]);
      if (!mapped) return null;
      if (Date.now() > mapped.expiresAt) {
        try {
          await pool.query('DELETE FROM sessions WHERE token = $1', [cleanToken]);
        } catch (_e) {}
        return null;
      }
      return mapped;
    },

    async deleteSession(token) {
      await ensureReady();
      const cleanToken = String(token || '').trim();
      if (!cleanToken) return { deleted: false };
      const res = await pool.query('DELETE FROM sessions WHERE token = $1 RETURNING token', [cleanToken]);
      return { deleted: (res.rowCount || res.rows?.length || 0) > 0 };
    },

    async getRelationshipStatus(viewerId, targetId) {
      await ensureReady();
      const v = String(viewerId || '').trim().toLowerCase();
      const t = String(targetId || '').trim().toLowerCase();
      if (!v || !t) return 'none';
      if (v === t) return 'self';
      const { rows } = await pool.query(
        `SELECT from_user_id, to_user_id, status
           FROM friend_relationships
          WHERE (from_user_id = $1 AND to_user_id = $2)
             OR (from_user_id = $2 AND to_user_id = $1)`,
        [v, t]
      );
      if (!rows || rows.length === 0) return 'none';
      if (rows.some((r) => r.status === 'blocked')) return 'blocked';
      if (rows.some((r) => r.status === 'accepted')) return 'friends';
      const sent = rows.find((r) => r.from_user_id === v && r.status === 'pending');
      if (sent) return 'pending_sent';
      const received = rows.find((r) => r.to_user_id === v && r.status === 'pending');
      if (received) return 'pending_received';
      return 'none';
    },

    async sendFriendRequest(fromUserId, toUserId) {
      await ensureReady();
      const fromId = String(fromUserId || '').trim().toLowerCase();
      const toId = String(toUserId || '').trim().toLowerCase();
      if (!fromId || !toId) {
        return { ok: false, statusCode: 400, code: 'INVALID_TARGET', error: 'Target user is required' };
      }
      if (fromId === toId) {
        return { ok: false, statusCode: 400, code: 'SELF_REQUEST', error: 'You cannot send a friend request to yourself' };
      }
      const [sender, target] = await Promise.all([this.getUserById(fromId), this.getUserById(toId)]);
      if (!sender || !target) {
        return { ok: false, statusCode: 404, code: 'USER_NOT_FOUND', error: 'Target user not found' };
      }
      const existing = await this.getRelationshipStatus(fromId, toId);
      if (existing === 'blocked') {
        return { ok: false, statusCode: 403, code: 'USER_BLOCKED', error: 'Cannot send friend request to this user' };
      }
      if (existing === 'friends') {
        return { ok: false, statusCode: 409, code: 'ALREADY_FRIENDS', error: 'You are already friends' };
      }
      if (existing === 'pending_sent') {
        return { ok: false, statusCode: 409, code: 'DUPLICATE_REQUEST', error: 'Friend request already sent' };
      }
      if (existing === 'pending_received') {
        return { ok: false, statusCode: 409, code: 'INCOMING_EXISTS', error: 'This user already sent you a friend request' };
      }

      const nowMs = Date.now();
      const relId = `${fromId}__${toId}`;
      await pool.query(
        `INSERT INTO friend_relationships (id, from_user_id, to_user_id, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'pending', $4, $4)
         ON CONFLICT (id) DO UPDATE SET status = 'pending', updated_at = $4`,
        [relId, fromId, toId, nowMs]
      );
      const notifId = `notif_req_${fromId}_${toId}_${nowMs}`;
      const senderName = sender.name || sender.firstName || sender.username;
      await pool.query(
        `INSERT INTO notifications (id, user_id, actor_id, kind, title, detail, unread, created_at)
         VALUES ($1, $2, $3, 'friend_request', $4, $5, TRUE, $6)`,
        [notifId, toId, fromId, `${senderName} sent you a friend request`, `@${sender.username}`, nowMs]
      );
      return {
        ok: true,
        relationship: { id: relId, fromUserId: fromId, toUserId: toId, status: 'pending', createdAt: nowMs },
        notification: { id: notifId, userId: toId, actorId: fromId, kind: 'friend_request', createdAt: nowMs }
      };
    },

    async respondFriendRequest(actorUserId, requesterUserId, action) {
      await ensureReady();
      const actorId = String(actorUserId || '').trim().toLowerCase();
      const reqId = String(requesterUserId || '').trim().toLowerCase();
      const relId = `${reqId}__${actorId}`;
      const { rows } = await pool.query(
        'SELECT id, status FROM friend_relationships WHERE id = $1 LIMIT 1',
        [relId]
      );
      if (!rows || rows.length === 0 || rows[0].status !== 'pending') {
        return { ok: false, statusCode: 404, code: 'REQUEST_NOT_FOUND', error: 'Pending friend request not found' };
      }
      const nowMs = Date.now();
      const nextStatus = action === 'accept' ? 'accepted' : 'declined';
      await pool.query(
        'UPDATE friend_relationships SET status = $1, updated_at = $2 WHERE id = $3',
        [nextStatus, nowMs, relId]
      );
      if (action === 'accept') {
        const actor = await this.getUserById(actorId);
        const actorName = actor?.name || actor?.firstName || actorId;
        const notifId = `notif_acc_${actorId}_${reqId}_${nowMs}`;
        await pool.query(
          `INSERT INTO notifications (id, user_id, actor_id, kind, title, detail, unread, created_at)
           VALUES ($1, $2, $3, 'request_accepted', $4, 'Now in your Friends', TRUE, $5)`,
          [notifId, reqId, actorId, `${actorName} accepted your friend request`, nowMs]
        );
      }
      return { ok: true, status: nextStatus, requesterId: reqId, actorId };
    },

    async listRelationships(userId) {
      await ensureReady();
      const uid = String(userId || '').trim().toLowerCase();
      const [relRes, notifRes] = await Promise.all([
        pool.query(
          'SELECT id, from_user_id, to_user_id, status, created_at, updated_at FROM friend_relationships WHERE from_user_id = $1 OR to_user_id = $1 ORDER BY updated_at DESC',
          [uid]
        ),
        pool.query(
          'SELECT id, user_id, actor_id, kind, title, detail, unread, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
          [uid]
        )
      ]);
      const friends = [];
      const incomingRequests = [];
      const outgoingRequests = [];
      for (const r of relRes.rows || []) {
        const otherId = r.from_user_id === uid ? r.to_user_id : r.from_user_id;
        const other = await this.getUserById(otherId);
        if (!other) continue;
        const firstName = other.firstName || (other.name || other.username || other.id).split(/\s+/)[0];
        const lastName = other.lastName || '';
        const initials =
          other.initials ||
          ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();
        const summary = {
          id: other.id,
          username: other.username,
          firstName,
          lastName,
          name: other.name || (lastName ? `${firstName} ${lastName}` : firstName),
          initials,
          shortInitial: (firstName[0] || 'U').toUpperCase(),
          avatarClass: other.avatarClass || 'av-ink',
          mutualCount: 0,
          createdAt: Number(r.created_at) || Date.now(),
          updatedAt: Number(r.updated_at) || Date.now(),
          ...(r.status === 'accepted' ? { entries: Array.isArray(other.entries) ? other.entries : [] } : {})
        };
        if (r.status === 'accepted') friends.push(summary);
        else if (r.status === 'pending' && r.to_user_id === uid) incomingRequests.push(summary);
        else if (r.status === 'pending' && r.from_user_id === uid) outgoingRequests.push(summary);
      }
      return {
        friends,
        incomingRequests,
        outgoingRequests,
        notifications: (notifRes.rows || []).map((n) => ({
          id: n.id,
          userId: n.user_id,
          actorId: n.actor_id,
          kind: n.kind,
          title: n.title,
          detail: n.detail,
          unread: Boolean(n.unread),
          createdAt: Number(n.created_at)
        }))
      };
    },

    async close() {
      if (!providedPool && typeof pool.end === 'function') {
        await pool.end();
      }
    }
  };
}

/* --------------------------------------------------------------------------
   Local JSON File Fallback Adapter (when DATABASE_URL is unset)
   -------------------------------------------------------------------------- */
export function createLocalFileAdapter({ dbFile = resolveDefaultDbFile(), autoSeed } = {}) {
  let _db = null;
  const shouldSeed = resolveLocalAutoSeed(autoSeed);

  function saveDatabase(db = _db) {
    if (!db) return;
    try {
      const dir = path.dirname(dbFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const serialized = JSON.stringify(db, null, 2);
      const tmp = `${dbFile}.tmp.${Date.now()}`;
      fs.writeFileSync(tmp, serialized, 'utf8');
      fs.renameSync(tmp, dbFile);
    } catch (_e) {
      // ignore write errors in read-only sandboxes
    }
  }

  function initDatabase() {
    if (_db) return _db;

    if (fs.existsSync(dbFile)) {
      try {
        const raw = fs.readFileSync(dbFile, 'utf8');
        _db = JSON.parse(raw);
        if (_db && typeof _db === 'object' && _db.users) {
          if (!_db.shareLinks || typeof _db.shareLinks !== 'object') _db.shareLinks = {};
          if (!_db.sessions || typeof _db.sessions !== 'object') _db.sessions = {};
          return _db;
        }
      } catch (_e) {
        // fallback to seed
      }
    }

    if (!shouldSeed) {
      _db = { users: {}, shareLinks: {}, sessions: {}, groups: [], createdAt: Date.now() };
      saveDatabase(_db);
      return _db;
    }

    const { users: seedUsers, entries: seedEntries, groups } = buildSeedRecords();
    const entriesByUser = {};
    for (const e of seedEntries) {
      if (!entriesByUser[e.userId]) entriesByUser[e.userId] = [];
      entriesByUser[e.userId].push({
        id: e.id,
        ownerId: e.userId,
        title: e.title,
        short: e.short,
        detail: e.detail,
        code: e.short,
        room: e.detail,
        day: e.day,
        dayIndex: e.day,
        days: e.days,
        start: e.start,
        end: e.end,
        kind: e.kind,
        source: e.source,
        repeat: e.repeat,
        notes: e.notes
      });
    }

    const users = {};
    for (const u of seedUsers) {
      users[u.id] = {
        ...u,
        entries: entriesByUser[u.id] || []
      };
    }

    _db = {
      users,
      shareLinks: {},
      sessions: {},
      groups,
      createdAt: Date.now()
    };

    saveDatabase(_db);
    return _db;
  }

  function getDatabase() {
    if (!_db) initDatabase();
    return _db;
  }

  function resetDatabase() {
    _db = null;
    if (fs.existsSync(dbFile)) {
      try {
        fs.unlinkSync(dbFile);
      } catch (_e) {}
    }
    return initDatabase();
  }

  return {
    mode: 'local',
    dbFile,
    initDatabase,
    saveDatabase,
    getDatabase,
    resetDatabase,

    async ensureReady() {
      initDatabase();
      return { seeded: false };
    },

    async getUserById(userId) {
      const db = getDatabase();
      const id = String(userId || '').trim().toLowerCase();
      return db.users[id] || null;
    },

    async findUserByLogin(query) {
      const db = getDatabase();
      const q = String(query || '').trim().toLowerCase().replace(/^@/, '');
      return (
        Object.values(db.users).find(
          (u) =>
            (u.username && u.username.toLowerCase() === q) ||
            (u.email && u.email.toLowerCase() === q)
        ) || null
      );
    },

    async findUserByGoogleOrEmail(googleSub, email) {
      const db = getDatabase();
      const sub = String(googleSub || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      return (
        Object.values(db.users).find(
          (u) =>
            (sub && u.googleSub && u.googleSub === sub) ||
            (cleanEmail && u.email && u.email.toLowerCase() === cleanEmail)
        ) || null
      );
    },

    async createUser(userObj) {
      const db = getDatabase();
      const record = {
        ...userObj,
        entries: Array.isArray(userObj.entries) ? [...userObj.entries] : []
      };
      db.users[record.id] = record;
      saveDatabase(db);
      return record;
    },

    async updateUser(userId, updates = {}) {
      const db = getDatabase();
      const id = String(userId || '').trim().toLowerCase();
      const existing = db.users[id];
      if (!existing) return null;
      for (const [k, v] of Object.entries(updates)) {
        if (v !== undefined && v !== null) {
          existing[k] = v;
        }
      }
      if (!Array.isArray(existing.entries)) existing.entries = [];
      saveDatabase(db);
      return existing;
    },

    async deleteUser(userId) {
      const db = getDatabase();
      const id = String(userId || '').trim().toLowerCase();
      if (!db.users[id]) {
        return { deleted: false };
      }
      delete db.users[id];
      for (const [token, link] of Object.entries(db.shareLinks)) {
        if (link.ownerId === id) {
          delete db.shareLinks[token];
        }
      }
      if (db.sessions && typeof db.sessions === 'object') {
        for (const [sessToken, sess] of Object.entries(db.sessions)) {
          if (String(sess?.userId || '').toLowerCase() === id) {
            delete db.sessions[sessToken];
          }
        }
      }
      saveDatabase(db);
      return { deleted: true };
    },

    async getScheduleEntries(userId) {
      const db = getDatabase();
      const id = String(userId || '').trim().toLowerCase();
      const user = db.users[id];
      if (!user) return null;
      return user.entries || [];
    },

    async replaceScheduleEntries(userId, entries = []) {
      const db = getDatabase();
      const id = String(userId || '').trim().toLowerCase();
      const user = db.users[id];
      if (!user) return { found: false, count: 0 };
      user.entries = entries.map((e, idx) => {
        const norm = normalizeEntryForStorage(e, id, idx);
        return {
          ...e,
          id: norm.id,
          ownerId: id,
          title: norm.title,
          short: norm.short,
          detail: norm.detail,
          code: norm.short,
          room: norm.detail,
          day: norm.day,
          dayIndex: norm.day,
          days: norm.days,
          start: norm.start,
          end: norm.end,
          kind: norm.kind,
          source: norm.source,
          repeat: norm.repeat,
          notes: norm.notes
        };
      });
      saveDatabase(db);
      return { found: true, count: user.entries.length };
    },

    async createShareLink(linkObj) {
      const db = getDatabase();
      const record = {
        ...linkObj,
        id: linkObj.token,
        token: linkObj.token
      };
      db.shareLinks[record.token] = record;
      saveDatabase(db);
      return record;
    },

    async getShareLinkByToken(token) {
      const db = getDatabase();
      return db.shareLinks[String(token || '')] || null;
    },

    async revokeShareLink(token) {
      const db = getDatabase();
      const existing = db.shareLinks[String(token || '')];
      if (!existing) {
        return { found: false, alreadyRevoked: false, expired: false, link: null };
      }
      if (existing.revoked) {
        return { found: true, alreadyRevoked: true, expired: false, link: existing };
      }
      if (Date.now() > existing.expiresAt) {
        return { found: true, alreadyRevoked: false, expired: true, link: existing };
      }
      existing.revoked = true;
      saveDatabase(db);
      return { found: true, alreadyRevoked: false, expired: false, link: existing };
    },

    async createSession(userId, { token = null, ttlMs = DEFAULT_SESSION_TTL_MS } = {}) {
      const db = getDatabase();
      if (!db.sessions || typeof db.sessions !== 'object') {
        db.sessions = {};
      }
      const cleanUserId = String(userId || '').trim().toLowerCase();
      const sessionToken =
        typeof token === 'string' && token.trim()
          ? token.trim()
          : crypto.randomBytes(32).toString('hex');
      const createdAt = Date.now();
      const expiresAt = createdAt + Number(ttlMs || DEFAULT_SESSION_TTL_MS);
      const record = {
        token: sessionToken,
        userId: cleanUserId,
        createdAt,
        expiresAt
      };
      db.sessions[sessionToken] = record;
      saveDatabase(db);
      return record;
    },

    async getSession(token) {
      const db = getDatabase();
      const cleanToken = String(token || '').trim();
      if (!cleanToken || !db.sessions) return null;
      const record = db.sessions[cleanToken] || null;
      if (!record) return null;
      if (Date.now() > Number(record.expiresAt)) {
        delete db.sessions[cleanToken];
        saveDatabase(db);
        return null;
      }
      return {
        token: record.token,
        userId: String(record.userId || '').trim().toLowerCase(),
        createdAt: Number(record.createdAt),
        expiresAt: Number(record.expiresAt)
      };
    },

    async deleteSession(token) {
      const db = getDatabase();
      const cleanToken = String(token || '').trim();
      if (!cleanToken || !db.sessions || !db.sessions[cleanToken]) {
        return { deleted: false };
      }
      delete db.sessions[cleanToken];
      saveDatabase(db);
      return { deleted: true };
    },

    async getRelationshipStatus(viewerId, targetId) {
      const db = getDatabase();
      const v = String(viewerId || '').trim().toLowerCase();
      const t = String(targetId || '').trim().toLowerCase();
      if (!v || !t) return 'none';
      if (v === t) return 'self';
      const rels = Object.values(db.friendRelationships || {}).filter(
        (r) =>
          (r.fromUserId === v && r.toUserId === t) ||
          (r.fromUserId === t && r.toUserId === v)
      );
      if (rels.length === 0) return 'none';
      if (rels.some((r) => r.status === 'blocked')) return 'blocked';
      if (rels.some((r) => r.status === 'accepted')) return 'friends';
      if (rels.some((r) => r.fromUserId === v && r.status === 'pending')) return 'pending_sent';
      if (rels.some((r) => r.toUserId === v && r.status === 'pending')) return 'pending_received';
      return 'none';
    },

    async sendFriendRequest(fromUserId, toUserId) {
      const db = getDatabase();
      const fromId = String(fromUserId || '').trim().toLowerCase();
      const toId = String(toUserId || '').trim().toLowerCase();
      if (!fromId || !toId) {
        return { ok: false, statusCode: 400, code: 'INVALID_TARGET', error: 'Target user is required' };
      }
      if (fromId === toId) {
        return { ok: false, statusCode: 400, code: 'SELF_REQUEST', error: 'You cannot send a friend request to yourself' };
      }
      const sender = db.users?.[fromId];
      const target = db.users?.[toId];
      if (!sender || !target) {
        return { ok: false, statusCode: 404, code: 'USER_NOT_FOUND', error: 'Target user not found' };
      }
      const existing = await this.getRelationshipStatus(fromId, toId);
      if (existing === 'blocked') {
        return { ok: false, statusCode: 403, code: 'USER_BLOCKED', error: 'Cannot send friend request to this user' };
      }
      if (existing === 'friends') {
        return { ok: false, statusCode: 409, code: 'ALREADY_FRIENDS', error: 'You are already friends' };
      }
      if (existing === 'pending_sent') {
        return { ok: false, statusCode: 409, code: 'DUPLICATE_REQUEST', error: 'Friend request already sent' };
      }
      if (existing === 'pending_received') {
        return { ok: false, statusCode: 409, code: 'INCOMING_EXISTS', error: 'This user already sent you a friend request' };
      }

      if (!db.friendRelationships) db.friendRelationships = {};
      if (!db.notifications) db.notifications = [];
      const nowMs = Date.now();
      const relId = `${fromId}__${toId}`;
      const relationship = {
        id: relId,
        fromUserId: fromId,
        toUserId: toId,
        status: 'pending',
        createdAt: nowMs,
        updatedAt: nowMs
      };
      db.friendRelationships[relId] = relationship;
      const senderName = sender.name || sender.firstName || sender.username;
      const notification = {
        id: `notif_req_${fromId}_${toId}_${nowMs}`,
        userId: toId,
        actorId: fromId,
        kind: 'friend_request',
        title: `${senderName} sent you a friend request`,
        detail: `@${sender.username}`,
        unread: true,
        createdAt: nowMs
      };
      db.notifications.unshift(notification);
      saveDatabase(db);
      return { ok: true, relationship, notification };
    },

    async respondFriendRequest(actorUserId, requesterUserId, action) {
      const db = getDatabase();
      const actorId = String(actorUserId || '').trim().toLowerCase();
      const reqId = String(requesterUserId || '').trim().toLowerCase();
      const relId = `${reqId}__${actorId}`;
      const rel = db.friendRelationships?.[relId];
      if (!rel || rel.status !== 'pending') {
        return { ok: false, statusCode: 404, code: 'REQUEST_NOT_FOUND', error: 'Pending friend request not found' };
      }
      const nowMs = Date.now();
      const nextStatus = action === 'accept' ? 'accepted' : 'declined';
      rel.status = nextStatus;
      rel.updatedAt = nowMs;
      if (action === 'accept') {
        if (!db.notifications) db.notifications = [];
        const actor = db.users?.[actorId];
        const actorName = actor?.name || actor?.firstName || actorId;
        db.notifications.unshift({
          id: `notif_acc_${actorId}_${reqId}_${nowMs}`,
          userId: reqId,
          actorId,
          kind: 'request_accepted',
          title: `${actorName} accepted your friend request`,
          detail: 'Now in your Friends',
          unread: true,
          createdAt: nowMs
        });
      }
      saveDatabase(db);
      return { ok: true, status: nextStatus, requesterId: reqId, actorId };
    },

    async listRelationships(userId) {
      const db = getDatabase();
      const uid = String(userId || '').trim().toLowerCase();
      const rels = Object.values(db.friendRelationships || {}).filter(
        (r) => r.fromUserId === uid || r.toUserId === uid
      );
      const friends = [];
      const incomingRequests = [];
      const outgoingRequests = [];
      for (const r of rels) {
        const otherId = r.fromUserId === uid ? r.toUserId : r.fromUserId;
        const other = db.users?.[otherId];
        if (!other) continue;
        const firstName = other.firstName || (other.name || other.username || other.id).split(/\s+/)[0];
        const lastName = other.lastName || '';
        const initials =
          other.initials ||
          ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();
        const summary = {
          id: other.id,
          username: other.username,
          firstName,
          lastName,
          name: other.name || (lastName ? `${firstName} ${lastName}` : firstName),
          initials,
          shortInitial: (firstName[0] || 'U').toUpperCase(),
          avatarClass: other.avatarClass || 'av-ink',
          mutualCount: 0,
          createdAt: Number(r.createdAt) || Date.now(),
          updatedAt: Number(r.updatedAt) || Date.now(),
          ...(r.status === 'accepted' ? { entries: Array.isArray(other.entries) ? other.entries : [] } : {})
        };
        if (r.status === 'accepted') friends.push(summary);
        else if (r.status === 'pending' && r.toUserId === uid) incomingRequests.push(summary);
        else if (r.status === 'pending' && r.fromUserId === uid) outgoingRequests.push(summary);
      }
      const notifications = (db.notifications || [])
        .filter((n) => n.userId === uid)
        .slice(0, 50);
      return { friends, incomingRequests, outgoingRequests, notifications };
    },

    async close() {}
  };
}

/* --------------------------------------------------------------------------
   Singleton Factory (Auto-selects Postgres when DATABASE_URL is set)
   -------------------------------------------------------------------------- */
let _activeClient = null;
let _activeUrlKey = null;

export function createDatabaseClient({
  databaseUrl = process.env.DATABASE_URL,
  pool = null,
  dbFile = resolveDefaultDbFile(),
  autoSeed
} = {}) {
  const cleanUrl = String(databaseUrl || '').trim();
  if (cleanUrl || pool) {
    return createPostgresAdapter({
      databaseUrl: cleanUrl,
      pool,
      ...(typeof autoSeed === 'boolean' ? { autoSeed } : {})
    });
  }
  return createLocalFileAdapter({ dbFile, autoSeed });
}

export function getDbClient() {
  const currentUrlKey = String(process.env.DATABASE_URL || '').trim();
  if (!_activeClient || _activeUrlKey !== currentUrlKey) {
    _activeUrlKey = currentUrlKey;
    _activeClient = createDatabaseClient({ databaseUrl: currentUrlKey });
  }
  return _activeClient;
}

export function setDbClientForTest(client) {
  _activeClient = client;
  _activeUrlKey = client ? String(process.env.DATABASE_URL || '').trim() : null;
}

export function resetDbClientSingleton() {
  _activeClient = null;
  _activeUrlKey = null;
}
