/* ==========================================================================
   CNU FREE V2 — BACKEND API & STATIC SERVER (server.js)
   Dual-mode: Local Node HTTP Server (npm start) + Vercel Serverless Function
   - Persistent PostgreSQL storage via db/client.js when DATABASE_URL is set,
     with local data/db.json fallback when DATABASE_URL is unset
   - Full REST API for Accounts, Google Sign-In, Schedules, Share Links, and
     Gemini Vision Timetable OCR
   - Cryptographically secure 128-bit unguessable tokens & server-enforced ACLs
   - Static asset serving for dist/ with SPA route fallbacks (local mode)
   ========================================================================== */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { avatarClassFromName } from './src/seed.js';
import { parseScheduleTitle, extractCleanRoomLocation, sanitizeNullableString } from './src/time.js';
export { sanitizeNullableString };
import { hashPassword, verifyPassword } from './db/init.js';
import { getDbClient } from './db/client.js';

export { hashPassword, verifyPassword };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DIST_DIR = path.join(__dirname, 'dist');
const PUBLIC_DIR = path.join(__dirname, 'public');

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
   Backwards-Compatible Local DB Helpers (for existing test suite & local CLI)
   -------------------------------------------------------------------------- */
export function initDatabase() {
  const client = getDbClient();
  if (typeof client.initDatabase === 'function') {
    return client.initDatabase();
  }
  return client.ensureReady();
}

export function saveDatabase(db) {
  const client = getDbClient();
  if (typeof client.saveDatabase === 'function') {
    return client.saveDatabase(db);
  }
  return undefined;
}

export function getDatabase() {
  const client = getDbClient();
  if (typeof client.getDatabase === 'function') {
    return client.getDatabase();
  }
  return null;
}

export function resetDatabase() {
  const client = getDbClient();
  if (typeof client.resetDatabase === 'function') {
    return client.resetDatabase();
  }
  return null;
}

/* --------------------------------------------------------------------------
   API Helpers & Constants
   -------------------------------------------------------------------------- */
function sendJson(res, statusCode, data, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
  return true;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const OCR_MAX_BODY_BYTES = 12 * 1024 * 1024;
const OCR_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_OCR_MAX_OUTPUT_TOKENS = 8192;

export function resolveOcrMaxOutputTokens(rawEnv = process.env.OCR_MAX_OUTPUT_TOKENS) {
  const parsed = Number(rawEnv);
  if (Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65536) {
    return Math.round(parsed);
  }
  return DEFAULT_OCR_MAX_OUTPUT_TOKENS;
}
const ALLOWED_OCR_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf'
]);

const GEMINI_OCR_SYSTEM_INSTRUCTION =
  'Extract university class schedule entries (one per meeting time). ' +
  'Ignore student info, IDs, units, TOTAL UNITS, fees, exam dates, BREAK/vacant rows, logos, and phone status bars. ' +
  'Put ONLY the room or location (e.g. D414, L307, Lab 2) in detail; never include section, teacher, instructor, or units in detail. ' +
  'Never guess unreadable values: leave missing fields empty and set needsReview=true with a short flagReason. ' +
  'Do not silently fix O/0 or I/1 confusables; keep exact text and set needsReview=true. ' +
  'Support M,T,W,TH,F,S,MW,TW,MWF,TTH,FRI,SAT,SUN, full day names, 12h/24h, 12:00NN (noon=720 min), TBA, and grid side-axis times. ' +
  'If AM/PM is missing/ambiguous, set amPmAmbiguous=true and needsReview=true.';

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
            items: { type: 'STRING' }
          },
          startTime: { type: 'STRING' },
          endTime: { type: 'STRING' },
          amPmAmbiguous: { type: 'BOOLEAN' },
          needsReview: { type: 'BOOLEAN' },
          flagReason: { type: 'STRING' }
        },
        required: ['title', 'days', 'needsReview']
      }
    }
  },
  required: ['classes']
};

function makeBadJsonError() {
  const err = new Error('Invalid JSON request body');
  err.statusCode = 400;
  return err;
}

function parseJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  // Handle pre-parsed bodies in serverless runtimes (e.g., Vercel Node functions)
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      const serialized = JSON.stringify(req.body);
      if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        return Promise.reject(err);
      }
      return Promise.resolve(req.body);
    }
    const rawStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (Buffer.byteLength(rawStr, 'utf8') > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      return Promise.reject(err);
    }
    try {
      return Promise.resolve(rawStr ? JSON.parse(rawStr) : {});
    } catch (_err) {
      return Promise.reject(makeBadJsonError());
    }
  }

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
      } catch (_err) {
        reject(makeBadJsonError());
      }
    });
    req.on('error', fail);
  });
}

const OCR_DAY_MAP = {
  mon: 0, monday: 0, m: 0,
  tue: 1, tues: 1, tuesday: 1, t: 1,
  wed: 2, wednesday: 2, w: 2,
  thu: 3, thur: 3, thurs: 3, thursday: 3, th: 3, r: 3,
  fri: 4, friday: 4, f: 4,
  sat: 5, saturday: 5, sa: 5, s: 5,
  sun: 6, sunday: 6, su: 6
};

const HEIC_FTYP_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif', 'avic'
]);

export function hasValidOcrFileSignature(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const mime = String(mimeType || '').trim().toLowerCase();

  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (mime === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    );
  }
  if (mime === 'image/heic' || mime === 'image/heif') {
    if (buffer.length < 12) return false;
    if (buffer.toString('ascii', 4, 8) !== 'ftyp') return false;
    const brand = buffer.toString('ascii', 8, 12).toLowerCase();
    return HEIC_FTYP_BRANDS.has(brand) || /^[a-z0-9 ]{4}$/.test(brand);
  }
  if (mime === 'application/pdf') {
    if (buffer.length < 5) return false;
    const head = buffer.subarray(0, Math.min(buffer.length, 16)).toString('ascii');
    return head.includes('%PDF-');
  }
  return false;
}

const OCR_NOISE_PATTERNS = [
  /^(break|lunch|lunch\s+break|recess|vacant|free|no\s+class|none|n\/a|-+)$/i,
  /\b(total\s+units|tuition|assessment|lab\s+fee|misc(?:ellaneous)?\s+fee|other\s+fees|amount\s+due|balance|payment|official\s+receipt|student\s+id|id\s+number|exam\s+date|prelim|midterm|final\s+exam)\b/i
];

export function isNoiseOcrEntry(subjectCode, title) {
  const combined = `${String(subjectCode || '').trim()} ${String(title || '').trim()}`.trim();
  if (!combined) return true;
  return OCR_NOISE_PATTERNS.some((re) => re.test(combined));
}

export function detectOcrConfusable(text) {
  const str = String(text || '').trim();
  if (!str) return null;
  // Suspected O inside a digit run (e.g. ITEC3O7, 1O:30) or 0 inside an uppercase letter prefix (e.g. C0MP101)
  if (/(?:\dO|O\d)/.test(str)) {
    return 'Check O vs 0 in detected text';
  }
  if (/(?:[A-Z]0[A-Z]|^0[A-Z]{2,})/.test(str)) {
    return 'Check 0 vs O in detected text';
  }
  // Suspected I inside a digit run (e.g. CS1I2) or 1 inside an uppercase letter prefix (e.g. 1TEC307, I1EC)
  if (/(?:\dI\d|\dI$)/.test(str)) {
    return 'Check I vs 1 in detected text';
  }
  if (/(?:^1[A-Z]{2,}|[A-Z]1[A-Z])/.test(str)) {
    return 'Check 1 vs I in detected text';
  }
  return null;
}

export function parseOcrDayTokens(val) {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 6) {
    return [val];
  }
  const raw = String(val ?? '').trim();
  if (!raw) return [];
  if (/^[0-6]$/.test(raw)) return [Number(raw)];

  const lower = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(OCR_DAY_MAP, lower)) {
    return [OCR_DAY_MAP[lower]];
  }

  // Split by common separators first (/, -, comma, whitespace)
  const parts = raw.split(/[\s,\/\-&]+/).filter(Boolean);
  if (parts.length > 1) {
    return parts.flatMap((p) => parseOcrDayTokens(p));
  }

  // Compound letter codes: MW, TW, MWF, TTH, MTWTHF, MTWTHFS, MWFSa, TThSa, etc.
  const upper = raw.toUpperCase();
  if (/^[MTWHFSUA]+$/.test(upper)) {
    const out = [];
    let i = 0;
    while (i < upper.length) {
      if (upper.startsWith('TH', i)) {
        out.push(3);
        i += 2;
      } else if (upper.startsWith('SA', i)) {
        out.push(5);
        i += 2;
      } else if (upper.startsWith('SU', i)) {
        out.push(6);
        i += 2;
      } else {
        const ch = upper[i];
        const map = { M: 0, T: 1, W: 2, H: 3, F: 4, S: 5 };
        if (map[ch] !== undefined) {
          out.push(map[ch]);
        } else {
          return [];
        }
        i += 1;
      }
    }
    return out;
  }

  return [];
}

export function parseOcrTimeWithMeta(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const mins = Math.round(val);
    return { minutes: mins, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  const str = String(val ?? '').trim();
  if (!str) {
    return { minutes: null, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  if (/^tba$/i.test(str)) {
    return { minutes: null, isTba: true, amPmAmbiguous: false, suggestedMinutes: null };
  }
  if (/^\d+(\.\d+)?$/.test(str)) {
    return { minutes: Math.round(Number(str)), isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  // Explicit 12:00NN / 12NN (Philippine university noon notation)
  const nnMatch = str.match(/^12(?::(\d{2}))?\s*nn$/i);
  if (nnMatch) {
    const mm = nnMatch[1] ? Number(nnMatch[1]) : 0;
    if (mm >= 0 && mm <= 59) {
      return { minutes: 12 * 60 + mm, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
    }
  }
  const m = str.match(/^(\d{1,2}):(\d{2})(?:\s*(am|pm|nn|mn))?$/i);
  if (!m) {
    return { minutes: null, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const meridiem = m[3] ? m[3].toLowerCase() : '';
  if (mm < 0 || mm > 59 || hh < 0 || hh > 24) {
    return { minutes: null, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }

  if (meridiem === 'nn') {
    return { minutes: 12 * 60 + mm, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  if (meridiem === 'mn') {
    return { minutes: mm, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  if (meridiem === 'pm') {
    if (hh < 12) hh += 12;
    return { minutes: hh * 60 + mm, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }
  if (meridiem === 'am') {
    if (hh === 12) hh = 0;
    return { minutes: hh * 60 + mm, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }

  // No AM/PM suffix: unambiguous 24h if hh === 0 or hh >= 13
  if (hh === 0 || hh >= 13) {
    return { minutes: hh * 60 + mm, isTba: false, amPmAmbiguous: false, suggestedMinutes: null };
  }

  // Bare 1:00–12:59 without AM/PM: flag ambiguous & provide non-binding campus-hours suggestion (7A–9P)
  const suggestedHour = hh >= 1 && hh <= 6 ? hh + 12 : hh;
  return {
    minutes: suggestedHour * 60 + mm,
    isTba: false,
    amPmAmbiguous: true,
    suggestedMinutes: suggestedHour * 60 + mm
  };
}

export function extractJsonFromGeminiText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  // Strip markdown code fences (e.g. ```json ... ```)
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch (_e) {
    // Fallback: locate the outermost JSON object or array within surrounding prose
    const firstObj = candidate.indexOf('{');
    const lastObj = candidate.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(candidate.slice(firstObj, lastObj + 1));
      } catch (_e2) {}
    }
    const firstArr = candidate.indexOf('[');
    const lastArr = candidate.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      try {
        return JSON.parse(candidate.slice(firstArr, lastArr + 1));
      } catch (_e3) {}
    }
    return null;
  }
}

export function rescuePartialClassesFromTruncatedJson(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];

  // Strip either a complete markdown fence or an unclosed leading ```json fence
  const closedFence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = closedFence
    ? closedFence[1].trim()
    : trimmed.replace(/^```(?:json)?\s*/i, '').trim();

  // Locate the opening "[" of either "classes": [ ... or a top-level [ ...
  const classesKeyMatch = candidate.match(/"classes"\s*:\s*\[/i);
  const arrStart = classesKeyMatch
    ? classesKeyMatch.index + classesKeyMatch[0].length - 1
    : candidate.indexOf('[');
  if (arrStart === -1) return [];

  const rescued = [];
  let inString = false;
  let escaped = false;
  let objDepth = 0;
  let objStart = -1;

  for (let i = arrStart + 1; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (objDepth === 0) {
        objStart = i;
      }
      objDepth += 1;
    } else if (ch === '}') {
      if (objDepth > 0) {
        objDepth -= 1;
        if (objDepth === 0 && objStart !== -1) {
          const slice = candidate.slice(objStart, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              rescued.push(parsed);
            }
          } catch (_e) {
            // Skip malformed fragment
          }
          objStart = -1;
        }
      }
    } else if (ch === ']' && objDepth === 0) {
      break;
    }
  }

  return rescued;
}

function sanitizeUpstreamReason(rawMessage) {
  const cleaned = String(rawMessage || '')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/key=[A-Za-z0-9_-]+/gi, 'key=[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
}

function formatGeminiUpstreamError(status, errPayload, model) {
  const upstreamStatus = String(errPayload?.error?.status || '').toUpperCase();
  const upstreamMsg = sanitizeUpstreamReason(errPayload?.error?.message || '');

  if (status === 429 || upstreamStatus === 'RESOURCE_EXHAUSTED') {
    return {
      httpStatus: 429,
      code: 'OCR_RATE_LIMITED',
      error: 'Gemini OCR quota or rate limit reached. Please wait a minute and try again.'
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    upstreamStatus === 'PERMISSION_DENIED' ||
    upstreamStatus === 'UNAUTHENTICATED' ||
    /api[_\s-]?key/i.test(upstreamMsg)
  ) {
    return {
      httpStatus: 502,
      code: 'OCR_AUTH_ERROR',
      error: 'Gemini API key was rejected (invalid or restricted GEMINI_API_KEY). Check your server environment configuration.'
    };
  }
  if (status === 404 || upstreamStatus === 'NOT_FOUND') {
    return {
      httpStatus: 502,
      code: 'OCR_MODEL_NOT_FOUND',
      error: `Configured OCR model "${model}" was not found. Update GEMINI_MODEL to a supported Gemini Vision model.`
    };
  }
  if (status === 400 || upstreamStatus === 'INVALID_ARGUMENT') {
    return {
      httpStatus: 422,
      code: 'OCR_INVALID_INPUT',
      error: upstreamMsg
        ? `Gemini could not read this file: ${upstreamMsg}`
        : 'Gemini rejected this file format or image data. Try a clearer PNG, JPG, or PDF under 3 MB.'
    };
  }
  if (status === 503 || status === 500 || upstreamStatus === 'UNAVAILABLE') {
    return {
      httpStatus: 503,
      code: 'OCR_UPSTREAM_UNAVAILABLE',
      error: 'Gemini OCR is temporarily overloaded. Please wait a few seconds and try again.'
    };
  }
  return {
    httpStatus: 502,
    code: 'OCR_UPSTREAM_ERROR',
    error: upstreamMsg
      ? `OCR upstream error (HTTP ${status}): ${upstreamMsg}`
      : `OCR service failed with HTTP ${status}. Please try again.`
  };
}

export function normalizeGeminiOcrClasses(rawList) {
  if (!Array.isArray(rawList)) return [];
  const normalized = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const subjectCode = sanitizeNullableString(item.subjectCode || item.code || '');
    const rawTitle = sanitizeNullableString(item.title || subjectCode || '');
    if (!rawTitle && !subjectCode) continue;
    if (isNoiseOcrEntry(subjectCode, rawTitle)) continue;

    const rawStartVal = typeof item.startTime === 'string' ? sanitizeNullableString(item.startTime) : (item.startTime ?? item.start);
    const rawEndVal = typeof item.endTime === 'string' ? sanitizeNullableString(item.endTime) : (item.endTime ?? item.end);
    const startMeta = parseOcrTimeWithMeta(rawStartVal);
    const endMeta = parseOcrTimeWithMeta(rawEndVal);
    const start = startMeta.minutes;
    const end = endMeta.minutes;

    const rawDays = Array.isArray(item.days)
      ? item.days
      : item.day !== undefined && item.day !== null
      ? [item.day]
      : [];
    const validDays = Array.from(
      new Set(rawDays.flatMap((d) => parseOcrDayTokens(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
    ).sort((a, b) => a - b);

    const reasons = [];
    const cleanFlagReason = sanitizeNullableString(item.flagReason);
    if (cleanFlagReason) reasons.push(cleanFlagReason);

    const isTba = startMeta.isTba || endMeta.isTba;
    if (isTba) reasons.push('Time is TBA — enter class time before saving');

    const amPmAmbiguous = Boolean(item.amPmAmbiguous || startMeta.amPmAmbiguous || endMeta.amPmAmbiguous);
    if (amPmAmbiguous) reasons.push('Confirm AM/PM (suggested time needs confirmation)');

    const isReversedTime =
      Number.isInteger(start) && Number.isInteger(end) && end <= start;
    const isTooShort =
      Number.isInteger(start) && Number.isInteger(end) && end > start && end - start < 15;
    const invalidTime =
      start === null ||
      end === null ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end > 1440 ||
      isReversedTime ||
      isTooShort;

    // Filter out sub-15-min noise or unparseable/out-of-range day rows unless explicitly flagged or TBA
    if ((isTooShort || (validDays.length === 0 && !isTba)) && !item.needsReview) {
      continue;
    }
    if (invalidTime && !isTba && !isReversedTime && !item.needsReview) {
      continue;
    }
    if (invalidTime && !isTba) {
      reasons.push(isReversedTime ? 'End time must be after start time' : 'Confirm class start and end time');
    }
    if (validDays.length === 0) {
      reasons.push('Select meeting day(s) before saving');
    }

    const confusableReason =
      detectOcrConfusable(subjectCode) ||
      detectOcrConfusable(rawTitle) ||
      detectOcrConfusable(item.room) ||
      detectOcrConfusable(item.section);
    if (confusableReason) {
      reasons.push(confusableReason);
    }

    const parsed = parseScheduleTitle(rawTitle);
    const section = sanitizeNullableString(item.section) || null;
    const rawRoom = sanitizeNullableString(item.room);
    const instructor = sanitizeNullableString(item.instructor) || null;
    const meetingType = sanitizeNullableString(item.meetingType) || null;
    const rawDetail = sanitizeNullableString(item.detail);
    const cleanRoom =
      extractCleanRoomLocation(rawDetail, rawRoom) ||
      extractCleanRoomLocation(parsed.detail || '');
    const resolvedDetail = cleanRoom;
    const displayBase = subjectCode && rawTitle !== subjectCode && !rawTitle.includes(subjectCode)
      ? `${subjectCode} ${rawTitle}`
      : rawTitle;
    const fullTitle =
      resolvedDetail && !displayBase.includes('(') ? `${displayBase} (${resolvedDetail})` : displayBase;

    const needsReview = Boolean(item.needsReview || isTba || amPmAmbiguous || invalidTime || validDays.length === 0 || confusableReason);
    const idx = normalized.length + 1;

    normalized.push({
      id: `ocr-${idx}`,
      subjectCode: subjectCode || parsed.short || rawTitle,
      title: fullTitle,
      short: parsed.short || subjectCode || rawTitle,
      detail: resolvedDetail,
      code: subjectCode || parsed.short || rawTitle,
      room: cleanRoom,
      section,
      instructor,
      meetingType,
      days: validDays,
      start: Number.isInteger(start) ? start : null,
      end: Number.isInteger(end) ? end : null,
      startTime: item.startTime ? String(item.startTime).trim() : null,
      endTime: item.endTime ? String(item.endTime).trim() : null,
      amPmAmbiguous,
      isTba,
      invalidRequired: Boolean(invalidTime || validDays.length === 0 || (!subjectCode && !rawTitle)),
      repeat: 'weekly',
      notes: instructor ? `Instructor: ${instructor}` : '',
      needsReview,
      flag: needsReview ? 'check_time' : null,
      flagReason: needsReview ? reasons[0] || 'Confirm detected day, time, or class details' : null
    });
  }

  return normalized;
}

function stripPasswordHash(user) {
  if (!user) return null;
  const { passwordHash: _ignored, ...safeUser } = user;
  return safeUser;
}

function extractBearerToken(req) {
  const headers = req?.headers || {};
  const authHeader = headers.authorization ?? headers.Authorization ?? '';
  if (typeof authHeader !== 'string') return '';
  const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export const SESSION_COOKIE_NAME = 'cnu_free_session';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function isHttpsRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https' || Boolean(req?.socket?.encrypted) || process.env.VERCEL === '1';
}

function buildSessionCookie(token, req) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}${
    isHttpsRequest(req) ? '; Secure' : ''
  }`;
}

function buildClearedSessionCookie(req) {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${
    isHttpsRequest(req) ? '; Secure' : ''
  }`;
}

function extractCookieToken(req) {
  const headers = req?.headers || {};
  const raw = headers.cookie ?? headers.Cookie ?? '';
  if (typeof raw !== 'string' || !raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== SESSION_COOKIE_NAME) continue;
    const value = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch (_e) {
      return value;
    }
  }
  return '';
}

function extractSessionToken(req) {
  return extractBearerToken(req) || extractCookieToken(req);
}

async function requireAuthSession(req, res, db) {
  const token = extractSessionToken(req);
  if (!token) {
    sendJson(res, 401, { ok: false, error: 'Authentication required' });
    return null;
  }
  const session = await db.getSession(token);
  if (!session || !session.userId) {
    sendJson(res, 401, { ok: false, error: 'Invalid or expired session token' });
    return null;
  }
  return {
    ...session,
    token,
    userId: String(session.userId).trim().toLowerCase()
  };
}

/* --------------------------------------------------------------------------
   API Route Dispatcher
   -------------------------------------------------------------------------- */
export async function handleApiRequest(req, res) {
  const db = getDbClient();
  const url = new URL(req.url || '/', 'http://localhost');
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end();
    return true;
  }

  // 0. GET /api/health
  if (method === 'GET' && pathname === '/api/health') {
    await db.ensureReady();
    return sendJson(res, 200, { ok: true, storage: db.mode });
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

    const existing = await db.getUserById(username);
    if (existing) {
      return sendJson(res, 409, { ok: false, error: 'Username is already taken' });
    }

    const newUser = await db.createUser({
      id: username,
      username,
      email,
      passwordHash: hashPassword(password),
      googleSub: null,
      firstName,
      lastName,
      name: lastName ? `${firstName} ${lastName}` : firstName,
      avatarClass: 'av-ink',
      entries: []
    });

    const session = await db.createSession(newUser.id);
    return sendJson(
      res,
      201,
      {
        ok: true,
        user: stripPasswordHash(newUser),
        entries: newUser.entries || [],
        token: session.token
      },
      { 'Set-Cookie': buildSessionCookie(session.token, req) }
    );
  }

  // 2. POST /api/auth/login
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await parseJsonBody(req);
    const query = String(body.username || body.email || '').trim().toLowerCase().replace(/^@/, '');
    const password = String(body.password || '');

    const user = await db.findUserByLogin(query);
    const verification = verifyPassword(password, user?.passwordHash);
    if (!user || !verification.valid) {
      return sendJson(res, 401, { ok: false, error: 'Invalid username or password' });
    }

    if (verification.needsUpgrade) {
      const upgradedHash = hashPassword(password);
      await db.updateUser(user.id, { passwordHash: upgradedHash });
    }

    const session = await db.createSession(user.id);
    const relationships =
      typeof db.listRelationships === 'function'
        ? await db.listRelationships(user.id)
        : { friends: [], incomingRequests: [], outgoingRequests: [], notifications: [] };
    return sendJson(
      res,
      200,
      {
        ok: true,
        user: stripPasswordHash(user),
        entries: user.entries || [],
        relationships,
        token: session.token
      },
      { 'Set-Cookie': buildSessionCookie(session.token, req) }
    );
  }

  // 2.1 POST /api/auth/logout (revokes server session + clears cookie)
  if (method === 'POST' && pathname === '/api/auth/logout') {
    const token = extractSessionToken(req);
    if (token) {
      await db.deleteSession(token);
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearedSessionCookie(req) });
  }

  // 2a. GET /api/auth/me (Verify active Bearer session and return current user + entries)
  if (method === 'GET' && pathname === '/api/auth/me') {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const user = await db.getUserById(auth.userId);
    if (!user) {
      return sendJson(res, 401, { ok: false, error: 'Session user no longer exists' });
    }
    const relationships =
      typeof db.listRelationships === 'function'
        ? await db.listRelationships(user.id)
        : { friends: [], incomingRequests: [], outgoingRequests: [], notifications: [] };
    return sendJson(res, 200, {
      ok: true,
      user: stripPasswordHash(user),
      entries: user.entries || [],
      relationships,
      token: auth.token
    });
  }

  // 2a-bis. GET /api/auth/google-config (Runtime public Google Client ID fallback)
  if (method === 'GET' && pathname === '/api/auth/google-config') {
    const clientId = String(
      process.env.VITE_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || ''
    ).trim();
    return sendJson(res, 200, { ok: true, clientId });
  }

  // 2b. POST /api/auth/google (Google Identity Services ID token verification & upsert)
  if (method === 'POST' && pathname === '/api/auth/google') {
    let body;
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        ok: false,
        error: err.statusCode && err.statusCode < 500 ? err.message : 'Invalid request body'
      });
    }

    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
    if (!idToken) {
      return sendJson(res, 400, { ok: false, error: 'Google ID token is required' });
    }

    const expectedClientId = String(
      process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || ''
    ).trim();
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

    const issuer = tokenInfo?.iss;
    if (issuer !== undefined && issuer !== 'accounts.google.com' && issuer !== 'https://accounts.google.com') {
      return sendJson(res, 401, { ok: false, error: 'Invalid Google ID token issuer' });
    }
    const expSeconds = Number(tokenInfo?.exp);
    if (tokenInfo?.exp !== undefined && Number.isFinite(expSeconds) && expSeconds * 1000 <= Date.now()) {
      return sendJson(res, 401, { ok: false, error: 'Google ID token has expired' });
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

    let userRecord = await db.findUserByGoogleOrEmail(googleSub, email);
    let isNewUser = false;

    if (userRecord) {
      userRecord = await db.updateUser(userRecord.id, {
        googleSub,
        email,
        firstName: userRecord.firstName || firstName,
        lastName: userRecord.lastName !== undefined ? userRecord.lastName : lastName,
        name: userRecord.name || fullName,
        avatarClass: userRecord.avatarClass || avatarClassFromName(userRecord.firstName || firstName)
      });
    } else {
      isNewUser = true;
      const baseHandle = email
        .split('@')[0]
        .toLowerCase()
        .replace(/[^a-z0-9._]/g, '')
        .replace(/^[._]+|[._]+$/g, '');
      let candidate = baseHandle.length >= 3 ? baseHandle.slice(0, 20) : `user${baseHandle || 'cnu'}`;
      let suffix = 1;
      while (await db.getUserById(candidate)) {
        const tag = String(suffix++);
        candidate = `${(baseHandle || 'user').slice(0, Math.max(3, 20 - tag.length))}${tag}`;
      }

      userRecord = await db.createUser({
        id: candidate,
        username: candidate,
        email,
        passwordHash: null,
        googleSub,
        authProvider: 'google',
        firstName,
        lastName,
        name: fullName,
        initials,
        shortInitial: firstName[0].toUpperCase(),
        avatarClass: avatarClassFromName(firstName),
        entries: []
      });
    }

    const session = await db.createSession(userRecord.id);
    const relationships =
      typeof db.listRelationships === 'function'
        ? await db.listRelationships(userRecord.id)
        : { friends: [], incomingRequests: [], outgoingRequests: [], notifications: [] };
    return sendJson(
      res,
      200,
      {
        ok: true,
        user: stripPasswordHash(userRecord),
        entries: userRecord.entries || [],
        relationships,
        token: session.token,
        isNewUser
      },
      { 'Set-Cookie': buildSessionCookie(session.token, req) }
    );
  }

  // 3. GET /api/users/:username
  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && method === 'GET') {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const uId = decodeURIComponent(userMatch[1]).toLowerCase();
    if (auth.userId !== uId) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: cannot read another user account' });
    }
    const user = await db.getUserById(uId);
    if (!user) {
      return sendJson(res, 404, { ok: false, error: 'User not found' });
    }
    return sendJson(res, 200, { ok: true, user: stripPasswordHash(user) });
  }

  // 4. DELETE /api/users/:userId (Durable Account Deletion - enforces Bearer ownership)
  if (userMatch && method === 'DELETE') {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const uId = decodeURIComponent(userMatch[1]).toLowerCase();
    if (auth.userId !== uId) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: cannot delete another user account' });
    }
    const { deleted } = await db.deleteUser(uId);
    if (!deleted) {
      return sendJson(res, 404, { ok: false, error: 'User not found' });
    }
    return sendJson(
      res,
      200,
      { ok: true, deleted: true },
      { 'Set-Cookie': buildClearedSessionCookie(req) }
    );
  }

  // 5. GET /api/schedules/:userId & PUT /api/schedules/:userId
  const scheduleMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (scheduleMatch) {
    const uId = decodeURIComponent(scheduleMatch[1]).toLowerCase();

    if (method === 'GET') {
      const auth = await requireAuthSession(req, res, db);
      if (!auth) return true;
      if (auth.userId !== uId) {
        return sendJson(res, 403, { ok: false, error: "Forbidden: cannot read another user's schedule" });
      }
      const entries = await db.getScheduleEntries(uId);
      if (entries === null) {
        return sendJson(res, 404, { ok: false, error: 'User not found' });
      }
      return sendJson(res, 200, { ok: true, entries });
    }

    if (method === 'PUT') {
      const auth = await requireAuthSession(req, res, db);
      if (!auth) return true;
      if (auth.userId !== uId) {
        return sendJson(res, 403, { ok: false, error: "Forbidden: cannot modify another user's schedule" });
      }
      const body = await parseJsonBody(req);
      if (!Array.isArray(body.entries)) {
        return sendJson(res, 400, { ok: false, error: 'Entries array is required' });
      }
      const saveRes = await db.replaceScheduleEntries(uId, body.entries);
      if (!saveRes.found) {
        return sendJson(res, 404, { ok: false, error: 'User not found' });
      }
      return sendJson(res, 200, { ok: true, count: saveRes.count });
    }
  }

  const resolvePublicOrigin = (request) => {
    const envUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (envUrl && /^https?:\/\//i.test(envUrl)) {
      return envUrl;
    }
    const host = String(request.headers?.['x-forwarded-host'] || request.headers?.host || '').trim();
    if (host) {
      const rawProto = String(request.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      const protocol = rawProto === 'https' || rawProto === 'http'
        ? rawProto
        : /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)
        ? 'http'
        : 'https';
      return `${protocol}://${host}`;
    }
    return 'https://cnu-free.vercel.app';
  };

  // 6. POST /api/shared-links & POST /api/share-links (Cryptographically secure 128-bit tokens)
  if (method === 'POST' && (pathname === '/api/shared-links' || pathname === '/api/share-links')) {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const body = await parseJsonBody(req);
    const requestedOwnerId =
      body.ownerId !== undefined && body.ownerId !== null && String(body.ownerId).trim() !== ''
        ? String(body.ownerId).trim().toLowerCase()
        : auth.userId;
    if (requestedOwnerId !== auth.userId) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: cannot create a share link for another user' });
    }
    const owner = await db.getUserById(auth.userId);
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

    const rawScope = String(body.visibility || body.audience || 'busy_free').trim().toLowerCase();
    const normalizedAudience =
      rawScope === 'full'
        ? 'full'
        : rawScope === 'specific_hours'
        ? 'specific_hours'
        : 'free_busy';
    const visibility = normalizedAudience === 'full' ? 'full' : 'busy_free';

    const expiryDays = Number(body.expiryDays) || 7;
    const nowMs = Date.now();
    const expiresAt = nowMs + expiryDays * 86400000;

    const newLink = await db.createShareLink({
      id: token,
      token,
      ownerId: owner.id,
      audience: normalizedAudience,
      visibility,
      mode: normalizedAudience,
      hoursStart: parseMinutes(body.hoursStart, 540),
      hoursEnd: parseMinutes(body.hoursEnd, 1020),
      createdAt: nowMs,
      expiresAt,
      expiryDays,
      revoked: false
    });

    const origin = resolvePublicOrigin(req);
    const urlStr = `${origin}/shared/${token}`;

    return sendJson(res, 201, {
      ok: true,
      link: { ...newLink, visibility, url: urlStr },
      url: urlStr,
      visibility,
      token
    });
  }

  // 7. GET /api/shared-links/:token & GET /api/s/:token (Public/guest read-only resolution with server-side privacy filtering)
  const shareTokenMatch = pathname.match(/^\/api\/(?:shared-links|s)\/([^/]+)$/);
  if (shareTokenMatch && method === 'GET') {
    const token = decodeURIComponent(shareTokenMatch[1]);
    const link = await db.getShareLinkByToken(token);

    if (!link) {
      return sendJson(res, 404, { ok: false, error: 'Share link not found' });
    }
    if (link.revoked) {
      return sendJson(res, 410, {
        ok: false,
        error: 'This share link has been revoked by the owner',
        revoked: true
      });
    }
    if (Date.now() > link.expiresAt) {
      return sendJson(res, 410, {
        ok: false,
        error: 'This share link has expired',
        expired: true
      });
    }

    const owner = await db.getUserById(link.ownerId);
    if (!owner) {
      return sendJson(res, 404, { ok: false, error: 'Owner account no longer exists' });
    }

    const isFull = link.audience === 'full' || link.visibility === 'full';
    const visibility = isFull ? 'full' : 'busy_free';

    // Only filter owner's entries by hoursStart/hoursEnd when audience === 'specific_hours'
    const rawEntries = owner.entries || [];
    const filteredEntries =
      link.audience === 'specific_hours'
        ? rawEntries.filter((e) => e.start < link.hoursEnd && e.end > link.hoursStart)
        : rawEntries;

    // Server-side privacy filter: strip all private class metadata whenever visibility !== 'full'
    const sharedEntries = isFull
      ? filteredEntries.map((e) => ({ ...e }))
      : filteredEntries.map((e) => {
          const {
            title: _t,
            short: _sh,
            detail: _d,
            room: _r,
            code: _c,
            subjectCode: _sc,
            section: _sec,
            instructor: _ins,
            meetingType: _mt,
            notes: _n,
            description: _desc,
            activity: _act,
            ...rest
          } = e;
          return rest;
        });

    let relationshipStatus = 'none';
    const optionalToken = extractSessionToken(req);
    if (optionalToken && typeof db.getRelationshipStatus === 'function') {
      const viewerSession = await db.getSession(optionalToken);
      if (viewerSession?.userId) {
        relationshipStatus = await db.getRelationshipStatus(viewerSession.userId, owner.id);
      }
    }

    return sendJson(res, 200, {
      ok: true,
      readOnly: true,
      visibility,
      relationshipStatus,
      link: { ...link, visibility },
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

  // 7b. GET /api/invite/:username (Resolve shareable profile/invite link + relationship status)
  const inviteMatch = pathname.match(/^\/api\/invite\/([^/]+)$/);
  if (inviteMatch && method === 'GET') {
    const rawHandle = decodeURIComponent(inviteMatch[1]).trim().toLowerCase();
    const target = (await db.findUserByLogin(rawHandle)) || (await db.getUserById(rawHandle));
    if (!target) {
      return sendJson(res, 404, { ok: false, error: 'Invite user not found' });
    }
    let relationshipStatus = 'none';
    let authenticated = false;
    const optionalToken = extractSessionToken(req);
    if (optionalToken) {
      const viewerSession = await db.getSession(optionalToken);
      if (viewerSession?.userId) {
        authenticated = true;
        if (typeof db.getRelationshipStatus === 'function') {
          relationshipStatus = await db.getRelationshipStatus(viewerSession.userId, target.id);
        }
      }
    }
    const origin = resolvePublicOrigin(req);
    return sendJson(res, 200, {
      ok: true,
      authenticated,
      relationshipStatus,
      inviteUrl: `${origin}/invite/${encodeURIComponent(target.username || target.id)}`,
      owner: {
        id: target.id,
        username: target.username,
        firstName: target.firstName,
        name: target.name,
        avatarClass: target.avatarClass
      }
    });
  }

  // 7c. Unified Friend Relationship Endpoints (/api/friends/*)
  if (method === 'GET' && pathname === '/api/friends/relationships') {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const data = typeof db.listRelationships === 'function'
      ? await db.listRelationships(auth.userId)
      : { friends: [], incomingRequests: [], outgoingRequests: [], notifications: [] };
    return sendJson(res, 200, { ok: true, ...data });
  }

  if (method === 'POST' && pathname === '/api/friends/requests') {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    let body;
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Invalid JSON request body' });
    }
    const rawTarget = String(body.targetUserId || body.personId || body.username || '')
      .trim()
      .toLowerCase()
      .replace(/^@/, '');
    if (!rawTarget) {
      return sendJson(res, 400, { ok: false, code: 'INVALID_TARGET', error: 'Target user is required' });
    }
    const targetUser = (await db.getUserById(rawTarget)) || (await db.findUserByLogin(rawTarget));
    if (!targetUser) {
      return sendJson(res, 404, { ok: false, code: 'USER_NOT_FOUND', error: 'Target user not found' });
    }
    const sendRes = await db.sendFriendRequest(auth.userId, targetUser.id);
    if (!sendRes.ok) {
      return sendJson(res, sendRes.statusCode || 400, {
        ok: false,
        code: sendRes.code,
        error: sendRes.error
      });
    }
    return sendJson(res, 201, {
      ok: true,
      relationshipStatus: 'pending_sent',
      relationship: sendRes.relationship,
      notification: sendRes.notification,
      targetUser: {
        id: targetUser.id,
        username: targetUser.username,
        firstName: targetUser.firstName,
        lastName: targetUser.lastName || '',
        name: targetUser.name,
        avatarClass: targetUser.avatarClass
      }
    });
  }

  const friendRespondMatch = pathname.match(/^\/api\/friends\/requests\/([^/]+)\/(accept|decline)$/);
  if (friendRespondMatch && method === 'POST') {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const rawRequester = decodeURIComponent(friendRespondMatch[1]).trim().toLowerCase().replace(/^@/, '');
    const resolvedRequester =
      (await db.getUserById(rawRequester)) || (await db.findUserByLogin(rawRequester));
    const requesterId = resolvedRequester ? resolvedRequester.id : rawRequester;
    const action = friendRespondMatch[2];
    const resp = await db.respondFriendRequest(auth.userId, requesterId, action);
    if (!resp.ok) {
      return sendJson(res, resp.statusCode || 400, {
        ok: false,
        code: resp.code,
        error: resp.error
      });
    }
    return sendJson(res, 200, {
      ok: true,
      status: resp.status,
      relationshipStatus: resp.status === 'accepted' ? 'friends' : 'none',
      requesterId: resp.requesterId
    });
  }

  // 8. DELETE /api/shared-links/:token, POST /api/shared-links/:token/revoke, & DELETE /api/share-links/:token
  const revokeMatch =
    pathname.match(/^\/api\/(?:shared-links|share-links)\/([^/]+)$/) ||
    (method === 'POST' ? pathname.match(/^\/api\/shared-links\/([^/]+)\/revoke$/) : null);
  if (revokeMatch && (method === 'DELETE' || method === 'POST')) {
    const auth = await requireAuthSession(req, res, db);
    if (!auth) return true;
    const token = decodeURIComponent(revokeMatch[1]);
    const existingLink = await db.getShareLinkByToken(token);
    if (!existingLink) {
      return sendJson(res, 404, { ok: false, error: 'Share link not found' });
    }
    if (String(existingLink.ownerId || '').toLowerCase() !== auth.userId) {
      return sendJson(res, 403, { ok: false, error: "Forbidden: cannot revoke another user's share link" });
    }
    const revokeRes = await db.revokeShareLink(token);
    if (!revokeRes.found) {
      return sendJson(res, 404, { ok: false, error: 'Share link not found' });
    }
    if (revokeRes.alreadyRevoked) {
      return sendJson(res, 410, {
        ok: false,
        error: 'This share link has already been revoked',
        revoked: true
      });
    }
    if (revokeRes.expired) {
      return sendJson(res, 410, {
        ok: false,
        error: 'This share link has already expired',
        expired: true
      });
    }
    return sendJson(res, 200, { ok: true, revoked: true });
  }

  // 9. POST /api/ocr/import (Server-Side Google Gemini Vision Timetable OCR)
  if (method === 'POST' && pathname === '/api/ocr/import') {
    const ocrAuth = await requireAuthSession(req, res, db);
    if (!ocrAuth) return true;

    let body;
    try {
      body = await parseJsonBody(req, OCR_MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        ok: false,
        error: err.statusCode && err.statusCode < 500 ? err.message : 'Invalid OCR request body'
      });
    }

    const rawMimeInput = String(body.mimeType || '').trim().toLowerCase();
    const rawMime = rawMimeInput === 'image/jpg' ? 'image/jpeg' : rawMimeInput;
    if (!ALLOWED_OCR_MIME_TYPES.has(rawMime)) {
      return sendJson(res, 400, {
        ok: false,
        code: 'OCR_UNSUPPORTED_MIME',
        error: 'Unsupported file format. Use JPEG, PNG, WebP, HEIC, HEIF, or PDF.'
      });
    }

    const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
    const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!cleanedBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)) {
      return sendJson(res, 400, {
        ok: false,
        code: 'OCR_INVALID_PAYLOAD',
        error: 'A valid base64-encoded timetable image or PDF is required.'
      });
    }

    const decodedBuf = Buffer.from(cleanedBase64, 'base64');
    const decodedSize = decodedBuf.length;
    if (decodedSize === 0) {
      return sendJson(res, 400, {
        ok: false,
        code: 'OCR_EMPTY_PAYLOAD',
        error: 'Uploaded timetable payload is empty.'
      });
    }
    if (decodedSize > OCR_MAX_IMAGE_BYTES) {
      return sendJson(res, 413, {
        ok: false,
        code: 'OCR_FILE_TOO_LARGE',
        error: 'File exceeds the 10 MB maximum size.'
      });
    }
    if (!hasValidOcrFileSignature(decodedBuf, rawMime)) {
      return sendJson(res, 400, {
        ok: false,
        code: 'OCR_INVALID_SIGNATURE',
        error:
          'Uploaded file does not match its declared image or PDF format. Upload a valid PNG, JPG, WebP, HEIC, or PDF timetable.'
      });
    }

    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return sendJson(res, 503, {
        ok: false,
        code: 'OCR_NOT_CONFIGURED',
        error: 'OCR service not configured (missing GEMINI_API_KEY)'
      });
    }

    const rawModel = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
    const model = rawModel.replace(/^models\//i, '').trim() || 'gemini-2.5-flash';
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const maxOutputTokens = resolveOcrMaxOutputTokens();
    const generationConfig = {
      responseMimeType: 'application/json',
      responseSchema: GEMINI_OCR_RESPONSE_SCHEMA,
      temperature: 0,
      maxOutputTokens
    };
    if (/^gemini-2\.5-flash/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const envOcrTimeout = Number(process.env.OCR_TIMEOUT_MS);
    const ocrTimeoutSignal =
      Number.isFinite(envOcrTimeout) && envOcrTimeout >= 1000 && envOcrTimeout <= 55000
        ? AbortSignal.timeout(envOcrTimeout)
        : AbortSignal.timeout(50000);

    let geminiRes;
    try {
      geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        signal: ocrTimeoutSignal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: GEMINI_OCR_SYSTEM_INSTRUCTION }]
          },
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text:
                    'Extract all class meeting entries across this timetable image or all pages of this PDF. ' +
                    'Return JSON matching the schema with one entry per meeting time.'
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
          generationConfig
        })
      });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return sendJson(res, isTimeout ? 504 : 502, {
        ok: false,
        code: isTimeout ? 'OCR_TIMEOUT' : 'OCR_NETWORK_ERROR',
        error: isTimeout
          ? 'Timetable OCR timed out. Please try a smaller or clearer file.'
          : 'Could not reach the OCR service. Please try again.'
      });
    }

    if (!geminiRes.ok) {
      let errPayload = null;
      try {
        errPayload = await geminiRes.json();
      } catch (_e) {
        errPayload = null;
      }
      const mapped = formatGeminiUpstreamError(geminiRes.status, errPayload, model);
      console.error('[ocr] Gemini upstream error, HTTP', geminiRes.status, mapped.code);
      return sendJson(res, mapped.httpStatus, {
        ok: false,
        code: mapped.code,
        error: mapped.error
      });
    }

    let geminiPayload;
    try {
      geminiPayload = await geminiRes.json();
    } catch (_e) {
      return sendJson(res, 502, {
        ok: false,
        code: 'OCR_BAD_RESPONSE',
        error: 'OCR service returned an unreadable response.'
      });
    }

    const blockReason = geminiPayload?.promptFeedback?.blockReason;
    if (blockReason) {
      return sendJson(res, 422, {
        ok: false,
        code: 'OCR_BLOCKED',
        error: `This file could not be processed by the OCR filter (${blockReason}). Try cropping to only the timetable grid.`
      });
    }

    const candidate = geminiPayload?.candidates?.[0] || null;
    const finishReason = String(candidate?.finishReason || '').toUpperCase();
    if (finishReason === 'SAFETY' || finishReason === 'RECITATION') {
      return sendJson(res, 422, {
        ok: false,
        code: 'OCR_BLOCKED',
        error: `OCR output was blocked (${finishReason}). Try cropping closely to only your class schedule.`
      });
    }

    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const outputParts = parts.filter((p) => p && !p.thought && typeof p.text === 'string');
    const rawText = outputParts
      .map((p) => p.text)
      .join('')
      .trim();

    const parsedJson = extractJsonFromGeminiText(rawText);
    const rescuedPartialClasses =
      !parsedJson && finishReason === 'MAX_TOKENS'
        ? rescuePartialClassesFromTruncatedJson(rawText)
        : [];

    const rawClasses = Array.isArray(parsedJson)
      ? parsedJson
      : Array.isArray(parsedJson?.classes)
      ? parsedJson.classes
      : rescuedPartialClasses;
    const drafts = normalizeGeminiOcrClasses(rawClasses);

    if (drafts.length === 0) {
      if (finishReason === 'MAX_TOKENS') {
        return sendJson(res, 422, {
          ok: false,
          code: 'OCR_TRUNCATED',
          error:
            'The schedule file was too dense and the OCR response was truncated before classes could be extracted. Try uploading a single-page screenshot or cropping to the timetable grid.'
        });
      }
      return sendJson(res, 422, {
        ok: false,
        code: parsedJson ? 'OCR_NO_CLASSES' : 'OCR_UNPARSEABLE',
        error: parsedJson
          ? 'No valid classes were detected in this timetable photo. Try a clearer screenshot.'
          : 'The OCR model returned an unexpected format instead of class times. Try a clearer screenshot or PDF.'
      });
    }

    const wasTruncated = finishReason === 'MAX_TOKENS';
    return sendJson(res, 200, {
      ok: true,
      drafts,
      classes: drafts,
      model,
      ...(wasTruncated
        ? {
            truncated: true,
            warning:
              'This timetable was very dense and hit the scan output limit. Review the detected classes and add any missing rows manually.'
          }
        : {})
    });
  }

  return false;
}

/* --------------------------------------------------------------------------
   Unified Request Handler (Local HTTP + Vercel Serverless)
   -------------------------------------------------------------------------- */
export async function handleRequest(req, res) {
  try {
    const handled = await handleApiRequest(req, res);
    if (handled) return;
  } catch (err) {
    const statusCode = Number(err?.statusCode) || 500;
    if (statusCode >= 500) {
      console.error('[api] Unhandled error:', err?.message || err);
    }
    return sendJson(res, statusCode, {
      ok: false,
      error: statusCode >= 500 ? 'Internal server error' : String(err?.message || 'Request failed')
    });
  }

  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath.startsWith('/api/')) {
    return sendJson(res, 404, { ok: false, error: 'API route not found' });
  }

  // Static files & SPA Routing (local server mode)
  const baseDir = fs.existsSync(path.join(DIST_DIR, 'index.html')) ? DIST_DIR : PUBLIC_DIR;

  if (urlPath.startsWith('/s/') || urlPath.startsWith('/shared/') || urlPath.startsWith('/invite/')) {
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
}

export function createServer() {
  return http.createServer((req, res) => {
    handleRequest(req, res);
  });
}

export const server = createServer();

const isDirectExecution =
  typeof process !== 'undefined' &&
  Boolean(process.argv?.[1]) &&
  path.resolve(process.argv[1]) === __filename;

if (process.env.NODE_ENV !== 'test' && !process.env.VERCEL && isDirectExecution) {
  getDbClient()
    .ensureReady()
    .then(() => {
      server.listen(PORT, '0.0.0.0', () => {
        console.log(
          `CNU Free API & static server running at http://localhost:${PORT} (storage: ${getDbClient().mode})`
        );
      });
    })
    .catch((err) => {
      console.error('Failed to initialize CNU Free database:', err);
      process.exit(1);
    });
}
