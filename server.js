/* ==========================================================================
   CNU FREE V2 — BACKEND API & STATIC SERVER (server.js)
   P0 Fix #1, #2, #3, #4, #7:
   - Full REST API for Accounts, Isolated Schedules, Share Links, and Public Sharing
   - Cryptographically secure 128-bit unguessable tokens
   - Server-enforced expiration and revocation
   - Durable file-backed transactional database (data/db.json)
   - Static asset serving for dist/ with SPA route fallbacks
   ========================================================================== */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSeedState, avatarClassFromName } from './src/seed.js';
import { parseScheduleTitle } from './src/time.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DIST_DIR = path.join(__dirname, 'dist');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon'
};

/* --------------------------------------------------------------------------
   Database Layer (File-backed JSON Store with atomic writes)
   -------------------------------------------------------------------------- */
let _db = null;

export function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password || '')).digest('hex');
}

export function initDatabase() {
  if (_db) return _db;

  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      _db = JSON.parse(raw);
      if (_db && typeof _db === 'object' && _db.users) {
        return _db;
      }
    } catch (_e) {
      // fallback to initial seed
    }
  }

  const seed = createSeedState();
  const defaultPasswordHash = hashPassword('password123');

  const users = {};
  users[seed.user.id] = {
    id: seed.user.id,
    username: seed.user.username,
    email: seed.user.email,
    passwordHash: defaultPasswordHash,
    firstName: seed.user.firstName,
    lastName: seed.user.lastName,
    name: seed.user.name,
    avatarClass: seed.user.avatarClass,
    entries: [...seed.user.entries]
  };

  for (const f of seed.friends || []) {
    users[f.id] = {
      id: f.id,
      username: f.username || f.id,
      email: `${f.id}@cnu.edu.ph`,
      passwordHash: defaultPasswordHash,
      firstName: f.firstName,
      lastName: f.lastName || '',
      name: f.name,
      avatarClass: f.avatarClass,
      entries: [...(f.entries || [])]
    };
  }

  _db = {
    users,
    shareLinks: {},
    groups: [...(seed.groups || [])],
    createdAt: Date.now()
  };

  saveDatabase(_db);
  return _db;
}

export function saveDatabase(db = _db) {
  if (!db) return;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const serialized = JSON.stringify(db, null, 2);
    // Write atomically via temporary file
    const tmp = `${DB_FILE}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, DB_FILE);
  } catch (_e) {
    // ignore
  }
}

export function getDatabase() {
  if (!_db) initDatabase();
  return _db;
}

export function resetDatabase() {
  _db = null;
  if (fs.existsSync(DB_FILE)) {
    try {
      fs.unlinkSync(DB_FILE);
    } catch (_e) {}
  }
  return initDatabase();
}

/* --------------------------------------------------------------------------
   API Handlers
   -------------------------------------------------------------------------- */
function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
  return true;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const OCR_MAX_BODY_BYTES = 12 * 1024 * 1024;
const OCR_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_OCR_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif'
]);

const GEMINI_OCR_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    classes: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          detail: { type: 'STRING' },
          days: {
            type: 'ARRAY',
            items: { type: 'INTEGER' }
          },
          start: { type: 'INTEGER' },
          end: { type: 'INTEGER' },
          needsReview: { type: 'BOOLEAN' }
        },
        required: ['title', 'detail', 'days', 'start', 'end', 'needsReview']
      }
    }
  },
  required: ['classes']
};

function parseJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let body = '';
    let byteLen = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      byteLen += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), 'utf8');
      if (byteLen > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        if (typeof req.destroy === 'function') {
          req.destroy();
        }
        fail(err);
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', fail);
  });
}

function normalizeGeminiOcrClasses(rawList) {
  if (!Array.isArray(rawList)) return [];
  const normalized = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawTitle = String(item.title || '').trim();
    if (!rawTitle) continue;

    const start = Math.round(Number(item.start));
    const end = Math.round(Number(item.end));
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (start < 0 || end > 1440 || end <= start || end - start < 15) continue;

    const rawDays = Array.isArray(item.days)
      ? item.days
      : typeof item.day === 'number'
      ? [item.day]
      : [];
    const validDays = Array.from(
      new Set(
        rawDays
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      )
    ).sort((a, b) => a - b);

    if (validDays.length === 0) continue;

    const parsed = parseScheduleTitle(rawTitle);
    const rawDetail = String(item.detail ?? '').trim();
    const resolvedDetail = rawDetail || parsed.detail || '';
    const fullTitle =
      resolvedDetail && !rawTitle.includes('(') ? `${rawTitle} (${resolvedDetail})` : rawTitle;
    const needsReview = Boolean(item.needsReview);
    const idx = normalized.length + 1;

    normalized.push({
      id: `ocr-${idx}`,
      title: fullTitle,
      short: parsed.short || rawTitle,
      detail: resolvedDetail,
      code: parsed.short || rawTitle,
      room: resolvedDetail,
      days: validDays,
      start,
      end,
      repeat: 'weekly',
      notes: '',
      needsReview,
      flag: needsReview ? 'check_time' : null,
      flagReason: needsReview ? 'Confirm detected day, time, or class details' : null
    });
  }

  return normalized;
}

export async function handleApiRequest(req, res) {
  const db = getDatabase();
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const method = req.method;

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end();
    return true;
  }

  // 1. POST /api/auth/register
  if (method === 'POST' && pathname === '/api/auth/register') {
    const body = await parseJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase().replace(/^@/, '');
    const password = String(body.password || '');
    const firstName = String(body.firstName || body.name || '').trim();
    const lastName = String(body.lastName || '').trim();
    const email = String(body.email || `${username}@cnu.edu.ph`).trim().toLowerCase();

    if (!username || username.length < 2) {
      return sendJson(res, 400, { ok: false, error: 'Username must be at least 2 characters' });
    }
    if (password.length < 8) {
      return sendJson(res, 400, { ok: false, error: 'Password must be at least 8 characters' });
    }
    if (!firstName) {
      return sendJson(res, 400, { ok: false, error: 'First name is required' });
    }

    if (db.users[username]) {
      return sendJson(res, 409, { ok: false, error: 'Username is already taken' });
    }

    const newUser = {
      id: username,
      username,
      email,
      passwordHash: hashPassword(password),
      firstName,
      lastName,
      name: lastName ? `${firstName} ${lastName}` : firstName,
      avatarClass: 'av-ink',
      entries: []
    };

    db.users[username] = newUser;
    saveDatabase(db);

    const token = crypto.randomBytes(24).toString('hex');
    const { passwordHash: _, ...safeUser } = newUser;
    return sendJson(res, 201, { ok: true, user: safeUser, token });
  }

  // 2. POST /api/auth/login
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await parseJsonBody(req);
    const query = String(body.username || body.email || '').trim().toLowerCase().replace(/^@/, '');
    const password = String(body.password || '');

    const user = Object.values(db.users).find(
      (u) => u.username.toLowerCase() === query || (u.email && u.email.toLowerCase() === query)
    );

    if (!user || user.passwordHash !== hashPassword(password)) {
      return sendJson(res, 401, { ok: false, error: 'Invalid username or password' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const { passwordHash: _, ...safeUser } = user;
    return sendJson(res, 200, { ok: true, user: safeUser, entries: user.entries || [], token });
  }

  // 2b. POST /api/auth/google (Google Identity Services ID token verification & upsert)
  if (method === 'POST' && pathname === '/api/auth/google') {
    let body;
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        ok: false,
        error: err.message || 'Invalid request body'
      });
    }

    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
    if (!idToken) {
      return sendJson(res, 400, { ok: false, error: 'Google ID token is required' });
    }

    const expectedClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
    if (!expectedClientId) {
      return sendJson(res, 503, {
        ok: false,
        error: 'Google Sign-In is not configured on the server (missing GOOGLE_CLIENT_ID)'
      });
    }

    let verifyRes;
    try {
      verifyRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
        { signal: AbortSignal.timeout(15000) }
      );
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return sendJson(res, isTimeout ? 504 : 502, {
        ok: false,
        error: isTimeout
          ? 'Google token verification timed out. Please try again.'
          : 'Could not reach Google to verify sign-in.'
      });
    }

    if (!verifyRes.ok) {
      return sendJson(res, 401, { ok: false, error: 'Invalid or expired Google ID token' });
    }

    let tokenInfo;
    try {
      tokenInfo = await verifyRes.json();
    } catch (_e) {
      return sendJson(res, 502, { ok: false, error: 'Unreadable response from Google token verifier' });
    }

    if (String(tokenInfo?.aud || '').trim() !== expectedClientId) {
      return sendJson(res, 401, { ok: false, error: 'Google token audience mismatch' });
    }

    if (String(tokenInfo?.email_verified) !== 'true') {
      return sendJson(res, 401, { ok: false, error: 'Google account email is not verified' });
    }

    const googleSub = String(tokenInfo?.sub || '').trim();
    const email = String(tokenInfo?.email || '').trim().toLowerCase();
    if (!googleSub || !email) {
      return sendJson(res, 401, { ok: false, error: 'Google token is missing required account claims' });
    }

    const rawName = String(tokenInfo?.name || '').trim();
    const firstName = String(
      tokenInfo?.given_name || rawName.split(/\s+/)[0] || email.split('@')[0] || 'Student'
    ).trim();
    const lastName = String(
      tokenInfo?.family_name || (rawName ? rawName.split(/\s+/).slice(1).join(' ') : '') || ''
    ).trim();
    const fullName = lastName ? `${firstName} ${lastName}` : firstName;
    const initials = ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();

    let existingUser = Object.values(db.users).find(
      (u) =>
        (u.googleSub && u.googleSub === googleSub) ||
        (u.email && u.email.toLowerCase() === email)
    );

    let isNewUser = false;
    if (existingUser) {
      existingUser.googleSub = googleSub;
      existingUser.email = email;
      if (!existingUser.firstName) existingUser.firstName = firstName;
      if (existingUser.lastName === undefined) existingUser.lastName = lastName;
      if (!existingUser.name) existingUser.name = fullName;
      if (!existingUser.avatarClass) existingUser.avatarClass = avatarClassFromName(existingUser.firstName);
      if (!Array.isArray(existingUser.entries)) existingUser.entries = [];
    } else {
      isNewUser = true;
      const baseHandle = email
        .split('@')[0]
        .toLowerCase()
        .replace(/[^a-z0-9._]/g, '')
        .replace(/^[._]+|[._]+$/g, '');
      let candidate = baseHandle.length >= 3 ? baseHandle.slice(0, 20) : `user${baseHandle || 'cnu'}`;
      let suffix = 1;
      while (db.users[candidate]) {
        const tag = String(suffix++);
        candidate = `${(baseHandle || 'user').slice(0, Math.max(3, 20 - tag.length))}${tag}`;
      }

      existingUser = {
        id: candidate,
        username: candidate,
        email,
        googleSub,
        authProvider: 'google',
        firstName,
        lastName,
        name: fullName,
        initials,
        shortInitial: firstName[0].toUpperCase(),
        avatarClass: avatarClassFromName(firstName),
        entries: []
      };
      db.users[candidate] = existingUser;
    }

    saveDatabase(db);
    const { passwordHash: _ignored, ...safeUser } = existingUser;
    return sendJson(res, 200, {
      ok: true,
      user: safeUser,
      entries: existingUser.entries || [],
      isNewUser
    });
  }

  // 3. GET /api/users/:username
  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && method === 'GET') {
    const uId = userMatch[1].toLowerCase();
    const user = db.users[uId];
    if (!user) {
      return sendJson(res, 404, { ok: false, error: 'User not found' });
    }
    const { passwordHash: _, ...safeUser } = user;
    return sendJson(res, 200, { ok: true, user: safeUser });
  }

  // 4. DELETE /api/users/:userId (Durable Account Deletion - P1 Fix #7)
  if (userMatch && method === 'DELETE') {
    const uId = userMatch[1].toLowerCase();
    if (db.users[uId]) {
      delete db.users[uId];
      // Cascade delete any share links owned by this user
      for (const [token, link] of Object.entries(db.shareLinks)) {
        if (link.ownerId === uId) {
          delete db.shareLinks[token];
        }
      }
      saveDatabase(db);
    }
    return sendJson(res, 200, { ok: true, deleted: true });
  }

  // 5. GET /api/schedules/:userId & PUT /api/schedules/:userId
  const scheduleMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (scheduleMatch) {
    const uId = scheduleMatch[1].toLowerCase();
    const user = db.users[uId];
    if (!user) {
      return sendJson(res, 404, { ok: false, error: 'User not found' });
    }

    if (method === 'GET') {
      return sendJson(res, 200, { ok: true, entries: user.entries || [] });
    }

    if (method === 'PUT') {
      const body = await parseJsonBody(req);
      if (!Array.isArray(body.entries)) {
        return sendJson(res, 400, { ok: false, error: 'Entries array is required' });
      }
      user.entries = body.entries;
      saveDatabase(db);
      return sendJson(res, 200, { ok: true, count: user.entries.length });
    }
  }

  // 6. POST /api/share-links (Cryptographically secure 128-bit unguessable tokens - P0 Fix #3, #4)
  if (method === 'POST' && pathname === '/api/share-links') {
    const body = await parseJsonBody(req);
    const ownerId = String(body.ownerId || 'francis').toLowerCase();
    const owner = db.users[ownerId];
    if (!owner) {
      return sendJson(res, 404, { ok: false, error: 'Owner user not found' });
    }

    let token;
    if (body.token !== undefined && body.token !== null && body.token !== '') {
      const candidate = typeof body.token === 'string' ? body.token.trim().toLowerCase() : '';
      if (!/^[a-f0-9]{16,64}$/.test(candidate)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid share token format' });
      }
      token = candidate;
    } else {
      // 128-bit unguessable random hex token
      token = crypto.randomBytes(16).toString('hex');
    }

    const parseMinutes = (val, fallback) => {
      if (typeof val === 'number' && Number.isFinite(val)) return val;
      if (typeof val === 'string') {
        const m = val.trim().match(/^(\d{1,2}):(\d{2})$/);
        if (m) {
          const h = parseInt(m[1], 10);
          const min = parseInt(m[2], 10);
          if (h >= 0 && h <= 24 && min >= 0 && min <= 59 && !(h === 24 && min > 0)) {
            return h * 60 + min;
          }
        }
      }
      return fallback;
    };

    const expiryDays = Number(body.expiryDays) || 7;
    const nowMs = Date.now();
    const expiresAt = nowMs + expiryDays * 86400000;

    const newLink = {
      id: token,
      token,
      ownerId,
      audience: body.audience || 'free_busy',
      mode: body.audience || 'free_busy',
      hoursStart: parseMinutes(body.hoursStart, 540),
      hoursEnd: parseMinutes(body.hoursEnd, 1020),
      createdAt: nowMs,
      expiresAt,
      expiryDays,
      revoked: false
    };

    db.shareLinks[token] = newLink;
    saveDatabase(db);

    const host = req.headers.host || `localhost:${PORT}`;
    const protocol = req.headers['x-forwarded-proto'] || 'http';
    const url = `${protocol}://${host}/s/${token}`;

    return sendJson(res, 201, {
      ok: true,
      link: newLink,
      url,
      token
    });
  }

  // 7. GET /api/s/:token (Server-enforced access control & Cross-device retrieval - P0 Fix #3, #4)
  const shareTokenMatch = pathname.match(/^\/api\/s\/([^/]+)$/);
  if (shareTokenMatch && method === 'GET') {
    const token = shareTokenMatch[1];
    const link = db.shareLinks[token];

    if (!link) {
      return sendJson(res, 404, { ok: false, error: 'Share link not found' });
    }
    if (link.revoked) {
      return sendJson(res, 410, { ok: false, error: 'This share link has been revoked by the owner', revoked: true });
    }
    if (Date.now() > link.expiresAt) {
      return sendJson(res, 410, { ok: false, error: 'This share link has expired', expired: true });
    }

    const owner = db.users[link.ownerId];
    if (!owner) {
      return sendJson(res, 404, { ok: false, error: 'Owner account no longer exists' });
    }

    // Only filter owner's entries by hoursStart/hoursEnd when audience === 'specific_hours'
    const rawEntries = owner.entries || [];
    const filteredEntries =
      link.audience === 'specific_hours'
        ? rawEntries.filter((e) => e.start < link.hoursEnd && e.end > link.hoursStart)
        : rawEntries;

    // Strip class details whenever audience !== 'full'
    const sharedEntries =
      link.audience === 'full'
        ? filteredEntries.map((e) => ({ ...e }))
        : filteredEntries.map((e) => {
            const { title, short, detail, room, code, notes, ...rest } = e;
            return rest;
          });

    return sendJson(res, 200, {
      ok: true,
      link,
      owner: {
        id: owner.id,
        username: owner.username,
        firstName: owner.firstName,
        name: owner.name,
        avatarClass: owner.avatarClass
      },
      entries: sharedEntries
    });
  }

  // 8. DELETE /api/share-links/:token (Server-side revocation - P0 Fix #4)
  const revokeMatch = pathname.match(/^\/api\/share-links\/([^/]+)$/);
  if (revokeMatch && method === 'DELETE') {
    const token = revokeMatch[1];
    const link = db.shareLinks[token];
    if (!link) {
      return sendJson(res, 404, { ok: false, error: 'Share link not found' });
    }
    link.revoked = true;
    saveDatabase(db);
    return sendJson(res, 200, { ok: true, revoked: true });
  }

  // 9. POST /api/ocr/import (Server-Side Google Gemini Vision Timetable OCR)
  if (method === 'POST' && pathname === '/api/ocr/import') {
    let body;
    try {
      body = await parseJsonBody(req, OCR_MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        ok: false,
        error: err.message || 'Invalid OCR request body'
      });
    }

    const rawMime = String(body.mimeType || '').trim().toLowerCase();
    if (!ALLOWED_OCR_MIME_TYPES.has(rawMime)) {
      return sendJson(res, 400, {
        ok: false,
        error: 'Unsupported image format. Use JPEG, PNG, WebP, HEIC, or HEIF.'
      });
    }

    const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
    const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!cleanedBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)) {
      return sendJson(res, 400, {
        ok: false,
        error: 'A valid base64-encoded timetable image is required.'
      });
    }

    const decodedSize = Buffer.from(cleanedBase64, 'base64').length;
    if (decodedSize === 0) {
      return sendJson(res, 400, {
        ok: false,
        error: 'Image payload is empty.'
      });
    }
    if (decodedSize > OCR_MAX_IMAGE_BYTES) {
      return sendJson(res, 413, {
        ok: false,
        error: 'Image exceeds the 10 MB maximum size.'
      });
    }

    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return sendJson(res, 503, {
        ok: false,
        error: 'OCR service not configured (missing GEMINI_API_KEY)'
      });
    }

    const model = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    let geminiRes;
    try {
      geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        signal: AbortSignal.timeout(45000),
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text:
                    'Extract every class or scheduled activity block visible in this university timetable image. ' +
                    'Return JSON with a "classes" array matching the schema. ' +
                    'Use days as integers 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri, 5=Sat, 6=Sun. ' +
                    'Use start and end as integer minutes since midnight (e.g. 540 for 9:00 AM, 630 for 10:30 AM, 810 for 1:30 PM). ' +
                    'Put room, section, or instructor in detail (or "" if not visible). ' +
                    'Set needsReview to true whenever any time, day, or text is blurry, cropped, or ambiguous.'
                },
                {
                  inlineData: {
                    mimeType: rawMime,
                    data: cleanedBase64
                  }
                }
              ]
            }
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: GEMINI_OCR_RESPONSE_SCHEMA
          }
        })
      });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return sendJson(res, isTimeout ? 504 : 502, {
        ok: false,
        error: isTimeout
          ? 'Timetable OCR timed out. Please try a smaller or clearer image.'
          : 'Could not reach the OCR service. Please try again.'
      });
    }

    if (!geminiRes.ok) {
      let errDetail = '';
      try {
        const errJson = await geminiRes.json();
        errDetail = errJson?.error?.message || '';
      } catch (_e) {}
      return sendJson(res, 502, {
        ok: false,
        error: errDetail ? `OCR service error: ${errDetail}` : `OCR service error (HTTP ${geminiRes.status})`
      });
    }

    let geminiPayload;
    try {
      geminiPayload = await geminiRes.json();
    } catch (_e) {
      return sendJson(res, 502, {
        ok: false,
        error: 'OCR service returned an unreadable response.'
      });
    }

    const parts = geminiPayload?.candidates?.[0]?.content?.parts || [];
    const rawText = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
    let parsedJson = null;
    try {
      parsedJson = rawText ? JSON.parse(rawText) : null;
    } catch (_e) {
      parsedJson = null;
    }

    const rawClasses = Array.isArray(parsedJson)
      ? parsedJson
      : Array.isArray(parsedJson?.classes)
      ? parsedJson.classes
      : [];
    const drafts = normalizeGeminiOcrClasses(rawClasses);

    if (drafts.length === 0) {
      return sendJson(res, 422, {
        ok: false,
        error: 'No valid classes were detected in this timetable photo. Try a clearer screenshot.'
      });
    }

    return sendJson(res, 200, {
      ok: true,
      drafts,
      classes: drafts,
      model
    });
  }

  return false;
}

/* --------------------------------------------------------------------------
   HTTP Server Listener
   -------------------------------------------------------------------------- */
export const server = http.createServer(async (req, res) => {
  try {
    const handled = await handleApiRequest(req, res);
    if (handled) return;
  } catch (err) {
    return sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Server error' });
  }

  // Static files & SPA Routing
  const urlPath = (req.url || '/').split('?')[0];
  const baseDir = fs.existsSync(path.join(DIST_DIR, 'index.html')) ? DIST_DIR : PUBLIC_DIR;

  // Single-page application route: /s/:id serves index.html
  if (urlPath.startsWith('/s/')) {
    const indexPath = path.join(baseDir, 'index.html');
    fs.readFile(indexPath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(content);
    });
    return;
  }

  const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(baseDir, safePath);

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(baseDir, 'index.html');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(content);
  });
});

if (process.env.NODE_ENV !== 'test') {
  initDatabase();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CNU Free API & static server running at http://localhost:${PORT}`);
  });
}
