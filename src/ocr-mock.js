/**
 * CNU Free — Mock Timetable OCR Reader (SPEC V2 §5.4 + Addendum B §6)
 * - In demo mode returns Francis's own classes grouped by title and pattern
 *   (9 grouped rows corresponding to Francis's 17 schedule entries),
 *   with ITMC314 (Fri 8:00 – 11:00 AM) flagged "Check time".
 */

import { parseScheduleTitle, extractCleanRoomLocation, sanitizeNullableString } from './time.js';

export const OCR_SCAN_DELAY_MS = 2200;

export function createDefaultOcrDrafts() {
  const rawGroups = [
    {
      id: 'ocr-1',
      title: 'ITEC307 (ZT33Am)',
      days: [0, 2],
      start: 9 * 60,
      end: 10 * 60 + 30,
      flag: null
    },
    {
      id: 'ocr-2',
      title: 'ITMC311 (ZT31Am)',
      days: [0, 2],
      start: 12 * 60,
      end: 13 * 60 + 30,
      flag: null
    },
    {
      id: 'ocr-3',
      title: 'Christian Moral Paradigm (THEN102) (N2Am)',
      days: [0, 2],
      start: 13 * 60 + 30,
      end: 15 * 60,
      flag: null
    },
    {
      id: 'ocr-4',
      title: 'ITMC311 (ZT31Am)',
      days: [1, 3],
      start: 8 * 60,
      end: 9 * 60,
      flag: null
    },
    {
      id: 'ocr-5',
      title: 'Philosophy of Religion (PHIN103) (N6Am)',
      days: [1, 3],
      start: 9 * 60,
      end: 10 * 60 + 30,
      flag: null
    },
    {
      id: 'ocr-6',
      title: 'ICSE046 (N1Am)',
      days: [1, 3],
      start: 13 * 60 + 30,
      end: 15 * 60,
      flag: null
    },
    {
      id: 'ocr-7',
      title: 'ITMC233 (ZT31Am)',
      days: [1, 3],
      start: 16 * 60 + 30,
      end: 18 * 60,
      flag: null
    },
    {
      id: 'ocr-8',
      title: 'ITMC312 (ZT32Am)',
      days: [1, 3],
      start: 18 * 60,
      end: 19 * 60 + 30,
      flag: null
    },
    {
      id: 'ocr-9',
      title: 'ITMC314 (ZT33Am)',
      days: [4],
      start: 8 * 60,
      end: 11 * 60,
      flag: 'check_time',
      flagReason: 'Confirm Fri 8:00 – 11:00 AM time block'
    }
  ];

  return rawGroups.map((item) => {
    const parsed = parseScheduleTitle(item.title);
    return {
      ...item,
      short: parsed.short,
      detail: parsed.detail,
      code: parsed.short,
      room: parsed.detail,
      repeat: 'weekly',
      notes: ''
    };
  });
}

let _activeAbortController = null;

export function cancelPendingOcr() {
  if (_activeAbortController) {
    try {
      _activeAbortController.abort();
    } catch (_e) {}
    _activeAbortController = null;
  }
}

function normalizeClientOcrDrafts(rawList = []) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((item) => item && typeof item === 'object' && String(item.title || item.short || item.subjectCode || '').trim())
    .map((item, idx) => {
      const subjectCode = sanitizeNullableString(item.subjectCode || item.code || '');
      const rawTitle = sanitizeNullableString(item.title || item.short || subjectCode || '');
      const parsed = parseScheduleTitle(rawTitle);
      const cleanRoom =
        extractCleanRoomLocation(item.detail ?? '', item.room ?? '') ||
        extractCleanRoomLocation(parsed.detail ?? '');
      const detail = cleanRoom;
      const short = sanitizeNullableString(item.short || parsed.short || subjectCode || rawTitle);
      const days = Array.isArray(item.days)
        ? item.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : typeof item.day === 'number'
        ? [item.day]
        : [];
      const start = item.start === null || item.start === undefined ? null : Number(item.start);
      const end = item.end === null || item.end === undefined ? null : Number(item.end);
      const invalidTime =
        start === null ||
        end === null ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end > 1440 ||
        end <= start;
      const invalidRequired = Boolean(item.invalidRequired || invalidTime || days.length === 0 || (!rawTitle && !subjectCode));
      const needsReview = Boolean(item.needsReview || item.flag === 'check_time' || invalidRequired);
      return {
        id: item.id || `ocr-${idx + 1}`,
        subjectCode: subjectCode || short,
        title: parsed.title || rawTitle,
        short,
        detail,
        code: subjectCode || short,
        room: cleanRoom,
        section: item.section || null,
        instructor: item.instructor || null,
        meetingType: item.meetingType || null,
        days,
        start: Number.isInteger(start) ? start : null,
        end: Number.isInteger(end) ? end : null,
        amPmAmbiguous: Boolean(item.amPmAmbiguous),
        isTba: Boolean(item.isTba),
        invalidRequired,
        repeat: item.repeat || 'weekly',
        notes: sanitizeNullableString(item.notes),
        needsReview,
        flag: item.flag || (needsReview ? 'check_time' : null),
        flagReason: sanitizeNullableString(item.flagReason) || (needsReview ? 'Confirm detected day, time, or class details' : null)
      };
    });
}

export const OCR_CLIENT_TIMEOUT_MS = 58000;

export async function scanTimetableImage({
  forceFailure = false,
  signal = null,
  image = null,
  endpoint = '/api/ocr/import',
  apiToken = null,
  timeoutMs = OCR_CLIENT_TIMEOUT_MS
} = {}) {
  cancelPendingOcr();

  if (signal?.aborted) {
    return { ok: false, cancelled: true, error: null, drafts: [], image: null };
  }

  // Dev toolbar toggle: short-circuit offline so Screen 25 can always be tested
  if (forceFailure) {
    return {
      ok: false,
      cancelled: false,
      error: 'Simulated OCR failure (Force OCR failure is enabled). Try another photo or disable the dev toggle.',
      drafts: [],
      image
    };
  }

  const ALLOWED_CLIENT_OCR_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/heic',
    'image/heif',
    'application/pdf'
  ]);

  const imageBase64 = String(image?.base64 || image?.imageBase64 || '').trim();
  const rawMime = String(image?.mimeType || image?.file?.type || '').trim().toLowerCase();
  const isPdfName = String(image?.filename || image?.file?.name || '').toLowerCase().endsWith('.pdf');
  const mimeType =
    rawMime === 'application/pdf' || (!rawMime && isPdfName)
      ? 'application/pdf'
      : rawMime === 'image/jpg'
      ? 'image/jpeg'
      : rawMime || 'image/jpeg';

  if (!ALLOWED_CLIENT_OCR_MIME_TYPES.has(mimeType)) {
    return {
      ok: false,
      cancelled: false,
      code: 'OCR_UNSUPPORTED_MIME',
      error: 'Unsupported file format. Upload a PNG, JPG, WebP, HEIC, or PDF timetable (max 3 MB).',
      drafts: [],
      image
    };
  }

  if (!imageBase64) {
    return {
      ok: false,
      cancelled: false,
      error: 'No timetable file data found. Choose a clearer photo or PDF and try again.',
      drafts: [],
      image
    };
  }

  const MAX_OCR_UPLOAD_BYTES = 3 * 1024 * 1024;
  const cleaned = imageBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  const estimatedBytes =
    typeof image?.fileSize === 'number' && image.fileSize > 0
      ? image.fileSize
      : Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_OCR_UPLOAD_BYTES) {
    return {
      ok: false,
      cancelled: false,
      error:
        mimeType === 'application/pdf'
          ? 'This PDF is too large (max 3 MB). Export a smaller schedule PDF or upload a screenshot instead.'
          : 'This image is too large (max 3 MB). Crop or compress the screenshot and try again.',
      drafts: [],
      image
    };
  }

  const controller = new AbortController();
  _activeAbortController = controller;
  let timedOut = false;
  let userCancelled = false;

  const onExternalAbort = () => {
    userCancelled = true;
    controller.abort();
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const effectiveTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : OCR_CLIENT_TIMEOUT_MS;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);

  try {
    if (typeof fetch !== 'function') {
      return {
        ok: false,
        cancelled: false,
        error: 'OCR upload is unavailable in this environment.',
        drafts: [],
        image
      };
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(apiToken ? { Authorization: `Bearer ${apiToken}` } : {})
      },
      body: JSON.stringify({
        imageBase64,
        mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType
      }),
      signal: controller.signal
    });

    if (userCancelled || signal?.aborted) {
      return { ok: false, cancelled: true, error: null, drafts: [], image };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_e) {
      data = null;
    }

    if (!response.ok || !data?.ok) {
      let fallbackError = `Could not read timetable file (HTTP ${response.status}).`;
      if (response.status === 401) {
        fallbackError = 'Your session expired. Sign in again to import your timetable.';
      } else if (response.status === 413) {
        fallbackError = 'This file is too large for upload (max 3 MB). Try a smaller screenshot or PDF.';
      } else if (response.status === 504) {
        fallbackError = 'Timetable OCR timed out. Please try a smaller or clearer file.';
      } else if (response.status === 503) {
        fallbackError = 'OCR service is temporarily unavailable. Please try again in a moment.';
      }
      return {
        ok: false,
        cancelled: false,
        code: data?.code || `HTTP_${response.status}`,
        error: data?.error || fallbackError,
        drafts: [],
        image
      };
    }

    const rawDrafts = Array.isArray(data.drafts)
      ? data.drafts
      : Array.isArray(data.classes)
      ? data.classes
      : [];
    const drafts = normalizeClientOcrDrafts(rawDrafts);

    if (drafts.length === 0) {
      return {
        ok: false,
        cancelled: false,
        error: data?.error || 'No valid classes were detected in this timetable photo.',
        drafts: [],
        image
      };
    }

    return {
      ok: true,
      cancelled: false,
      error: null,
      drafts,
      image,
      truncated: Boolean(data?.truncated),
      warning: data?.warning || null
    };
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        cancelled: false,
        timedOut: true,
        code: 'OCR_CLIENT_TIMEOUT',
        error: 'Timetable OCR timed out. Please try a smaller or clearer screenshot or PDF.',
        drafts: [],
        image
      };
    }
    if (userCancelled || signal?.aborted || err?.name === 'AbortError') {
      return { ok: false, cancelled: true, error: null, drafts: [], image };
    }
    return {
      ok: false,
      cancelled: false,
      error: err?.message || 'Could not reach the OCR server. Check your connection and try again.',
      drafts: [],
      image
    };
  } finally {
    clearTimeout(timeoutId);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (_activeAbortController === controller) {
      _activeAbortController = null;
    }
  }
}

export const runMockOcr = scanTimetableImage;
export const runTimetableOcr = scanTimetableImage;

export function isOcrDraftInvalid(d) {
  if (!d || typeof d !== 'object') return true;
  const hasId = Boolean(String(d.title || d.short || d.subjectCode || d.code || '').trim());
  const days = Array.isArray(d.days)
    ? d.days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    : typeof d.day === 'number' && d.day >= 0 && d.day <= 6
    ? [d.day]
    : [];
  const start = d.start === null || d.start === undefined ? NaN : Number(d.start);
  const end = d.end === null || d.end === undefined ? NaN : Number(d.end);
  const validTimes = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= 1440 && end > start;
  return !hasId || days.length === 0 || !validTimes;
}

export function countFlaggedOcrDrafts(drafts = []) {
  if (!Array.isArray(drafts)) return 0;
  return drafts.filter((d) => Boolean(d.flag || d.needsCheck || isOcrDraftInvalid(d))).length;
}

export function canSaveOcrDrafts(drafts = []) {
  if (!Array.isArray(drafts) || drafts.length === 0) return false;
  return countFlaggedOcrDrafts(drafts) === 0;
}

export function analyzeOcrDraftsForReview(drafts = [], existingEntries = [], strategy = 'replace') {
  const list = Array.isArray(drafts) ? drafts : [];
  const flaggedCount = countFlaggedOcrDrafts(list);
  const invalidCount = list.filter((d) => isOcrDraftInvalid(d)).length;
  const overlaps = [];
  const duplicates = [];

  const expand = (items, source) => {
    const out = [];
    for (const item of items || []) {
      if (!item || typeof item !== 'object') continue;
      const start = Number(item.start);
      const end = Number(item.end);
      if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) continue;
      const days = Array.isArray(item.days)
        ? item.days
        : typeof item.day === 'number'
        ? [item.day]
        : typeof item.dayIndex === 'number'
        ? [item.dayIndex]
        : [];
      const label = String(item.short || item.subjectCode || item.code || item.title || '').trim();
      for (const day of days) {
        if (!Number.isInteger(day) || day < 0 || day > 6) continue;
        out.push({ id: item.id, label, day, start, end, source });
      }
    }
    return out;
  };

  const draftSlots = expand(list, 'draft');
  const existingSlots = strategy === 'merge' ? expand(existingEntries, 'existing') : [];

  for (let i = 0; i < draftSlots.length; i += 1) {
    for (let j = i + 1; j < draftSlots.length; j += 1) {
      const a = draftSlots[i];
      const b = draftSlots[j];
      if (a.day !== b.day) continue;
      if (a.start === b.start && a.end === b.end && a.label.toLowerCase() === b.label.toLowerCase()) {
        duplicates.push({ a: a.label, b: b.label, day: a.day, start: a.start, end: a.end });
      } else if (a.start < b.end && b.start < a.end) {
        overlaps.push({ a: a.label, b: b.label, day: a.day, start: Math.max(a.start, b.start), end: Math.min(a.end, b.end) });
      }
    }
    for (const ex of existingSlots) {
      const a = draftSlots[i];
      if (a.day !== ex.day) continue;
      if (a.start === ex.start && a.end === ex.end && a.label.toLowerCase() === ex.label.toLowerCase()) {
        duplicates.push({ a: a.label, b: ex.label, day: a.day, start: a.start, end: a.end, vsExisting: true });
      } else if (a.start < ex.end && ex.start < a.end) {
        overlaps.push({ a: a.label, b: ex.label, day: a.day, start: Math.max(a.start, ex.start), end: Math.min(a.end, ex.end), vsExisting: true });
      }
    }
  }

  return {
    canSave: list.length > 0 && flaggedCount === 0 && invalidCount === 0,
    flaggedCount,
    invalidCount,
    overlaps,
    duplicates
  };
}
