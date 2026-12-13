/**
 * CNU Free — Mock Timetable OCR Reader (SPEC V2 §5.4 + Addendum B §6)
 * - In demo mode returns Francis's own classes grouped by title and pattern
 *   (9 grouped rows corresponding to Francis's 17 schedule entries),
 *   with ITMC314 (Fri 8:00 – 11:00 AM) flagged "Check time".
 */

import { parseScheduleTitle } from './time.js';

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
    .filter((item) => item && typeof item === 'object' && String(item.title || item.short || '').trim())
    .map((item, idx) => {
      const rawTitle = String(item.title || item.short || '').trim();
      const parsed = parseScheduleTitle(rawTitle);
      const detail = String(item.detail ?? item.room ?? parsed.detail ?? '').trim();
      const short = String(item.short || parsed.short || rawTitle).trim();
      const days = Array.isArray(item.days)
        ? item.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : typeof item.day === 'number'
        ? [item.day]
        : [];
      const needsReview = Boolean(item.needsReview || item.flag === 'check_time');
      return {
        id: item.id || `ocr-${idx + 1}`,
        title: parsed.title || rawTitle,
        short,
        detail,
        code: item.code || short,
        room: detail,
        days,
        start: Number(item.start),
        end: Number(item.end),
        repeat: item.repeat || 'weekly',
        notes: item.notes || '',
        needsReview,
        flag: item.flag || (needsReview ? 'check_time' : null),
        flagReason: item.flagReason || (needsReview ? 'Confirm detected day, time, or class details' : null)
      };
    });
}

export async function scanTimetableImage({
  forceFailure = false,
  signal = null,
  image = null,
  endpoint = '/api/ocr/import'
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

  const imageBase64 = String(image?.base64 || image?.imageBase64 || '').trim();
  const mimeType = String(image?.mimeType || image?.file?.type || 'image/jpeg').trim().toLowerCase();

  if (!imageBase64) {
    return {
      ok: false,
      cancelled: false,
      error: 'No timetable image data found. Choose a clearer photo and try again.',
      drafts: [],
      image
    };
  }

  const controller = new AbortController();
  _activeAbortController = controller;

  const onExternalAbort = () => {
    controller.abort();
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64,
        mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType
      }),
      signal: controller.signal
    });

    if (controller.signal.aborted || signal?.aborted) {
      return { ok: false, cancelled: true, error: null, drafts: [], image };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_e) {
      data = null;
    }

    if (!response.ok || !data?.ok) {
      return {
        ok: false,
        cancelled: false,
        error: data?.error || `Could not read timetable photo (HTTP ${response.status}).`,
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
      image
    };
  } catch (err) {
    if (controller.signal.aborted || signal?.aborted || err?.name === 'AbortError') {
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

export function countFlaggedOcrDrafts(drafts = []) {
  if (!Array.isArray(drafts)) return 0;
  return drafts.filter((d) => Boolean(d.flag || d.needsCheck)).length;
}

export function canSaveOcrDrafts(drafts = []) {
  if (!Array.isArray(drafts) || drafts.length === 0) return false;
  return countFlaggedOcrDrafts(drafts) === 0;
}
