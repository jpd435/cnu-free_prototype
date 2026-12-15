/**
 * CNU Free — Central Store, Single Schedule Write Path & Memoized Selectors
 * (SPEC V2 + Addendum B + Addendum C)
 *
 * Addendum C §1 — SINGLE WRITE PATH:
 * All changes to anyone's schedule go through ONE store action set:
 *   - addEntry
 *   - updateEntry
 *   - deleteEntry
 *   - importEntries (OCR save)
 *   - applySimulatedChange (dev menu)
 *   (plus Undo of any schedule change)
 * Each action validates (V2 §4.6), writes, bumps state.scheduleRev (a number),
 * persists BEFORE emitting (rolling back + showing an error toast if persistence fails),
 * recomputes the next boundary timer on the shared status clock, and emits ONE change event:
 *   { ownerId, entryIds, rev, changedDays[] }
 *
 * Addendum C §2 — DERIVED STATE, NEVER STORED:
 * Pure memoized selectors computed from (schedules, scheduleRev/ownerScheduleRev, privacy, clockMinute):
 *   - selectPersonStatus / selectFriendsAvailability
 *   - selectYourDay ( alias selectUserDayStatus )
 *   - selectOverlap / selectOverlapViewData
 *   - selectBestWindowForMostPeople ( alias selectNowBestWindow )
 *   - selectGroupNextAllFree
 *   - selectFreeTogether
 *   - selectLinkPreview
 *   - selectMyScheduleView
 */

import { createSeedState, createCleanState, createProductionCleanState, migrateState } from './seed.js';
import {
  now,
  status,
  formatTime12,
  formatRange,
  formatCompactRange,
  formatDuration,
  formatDurationLong,
  formatRelativeTime,
  parseTimeInputToMinutes,
  minutesToTimeInput,
  getEntriesForDay,
  getMergedBusySpans,
  computeFreeIntervals,
  parseScheduleTitle,
  extractCleanRoomLocation,
  DAY_WINDOW_START,
  DAY_WINDOW_END,
  getWeekDates,
  WEEKDAY_SHORT
} from './time.js';
import { registerScheduleBoundaryProvider, scheduleNextTimers } from './clock.js';
import {
  overlap,
  findNextDayWithOverlap,
  bestWindowForMostPeople
} from './overlap.js';
import {
  privacyLevelToLabel,
  labelToPrivacyLevel
} from './privacy.js';
import {
  validateClassEntry,
  validateProfileForm,
  validateAuthForm,
  validateGroupName,
  validateProposalInput,
  validateShareLinkConfig,
  validateAccessRuleInput
} from './validators.js';
import { canSaveOcrDrafts, createDefaultOcrDrafts } from './ocr-mock.js';
import { storageBridge, isInspectorMode } from './native.js';

export const STORAGE_KEY = 'cnu_free_v3_state';
export const THEME_STORAGE_KEY = 'cnu_free_theme_mode';
export const VALID_THEME_MODES = ['light', 'dark', 'system'];

export function normalizeThemeMode(mode) {
  return VALID_THEME_MODES.includes(mode) ? mode : 'light';
}

export function loadThemeMode() {
  try {
    const raw = storageBridge.getSync(THEME_STORAGE_KEY);
    if (raw) {
      return normalizeThemeMode(String(raw).trim());
    }
  } catch (_e) {
    // ignore storage errors
  }
  return 'light';
}

export function saveThemeMode(mode) {
  const normalized = normalizeThemeMode(mode);
  try {
    storageBridge.setSync(THEME_STORAGE_KEY, normalized);
  } catch (_e) {
    // ignore storage errors
  }
  return normalized;
}

export const PENDING_LINK_STORAGE_KEY = 'cnu_free_pending_link';

export function savePendingLinkContext(ctx) {
  if (!ctx || !ctx.type || !ctx.value) return;
  try {
    storageBridge.setSync(PENDING_LINK_STORAGE_KEY, JSON.stringify(ctx));
  } catch (_e) {}
}

export function loadPendingLinkContext() {
  try {
    const raw = storageBridge.getSync(PENDING_LINK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.type === 'invite' || parsed.type === 'shared') && parsed.value) {
      return parsed;
    }
  } catch (_e) {}
  return null;
}

export function clearPendingLinkContext() {
  try {
    storageBridge.removeSync(PENDING_LINK_STORAGE_KEY);
  } catch (_e) {}
}

const _inFlightFriendActions = new Set();

/**
 * Generates an unguessable 128-bit hex token for public share links (P0 Fix #4).
 */
export function generateSecureToken() {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '');
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  }
  return Array.from({ length: 4 }, () => Math.random().toString(36).slice(2)).join('').slice(0, 32);
}

// Non-persisted, in-memory credential verifier map for offline/demo sign-in checks.
// Never stored in _state.accounts, localStorage, or Capacitor Preferences.
const _inMemoryCredentialVerifiers = new Map();

function computeLocalVerifier(secret) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const str = String(secret || '');
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

const DEFAULT_DEMO_VERIFIER = computeLocalVerifier('password123');

let _state = loadInitialStateSync();
const _listeners = new Set();
const _scheduleChangeListeners = new Set();
const _undoStack = [];
let _forcePersistFailure = false;
let _lastChangeEvent = null;
let _errorToastHandler = null;

// Provide all visible schedule entries to clock.js so it fires exact boundary timers
registerScheduleBoundaryProvider(() => {
  if (!_state) return [];
  const userEntries = _state.user?.entries || [];
  const friendEntries = (_state.friends || []).flatMap((f) => f.entries || []);
  return [...userEntries, ...friendEntries];
});

function cloneState(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function sanitizeAccountRecord(account) {
  if (!account || typeof account !== 'object') return account;
  const { password: _removedPassword, passwordHash: _removedHash, ...safe } = account;
  return safe;
}

function sanitizeStateForStorage(state) {
  const sanitizedAccounts = {};
  for (const [accId, acc] of Object.entries(state.accounts || {})) {
    sanitizedAccounts[accId] = sanitizeAccountRecord(acc);
  }
  const sanitizedUser = sanitizeAccountRecord(state.user);
  const sanitizedUi = state.ui
    ? {
        ...state.ui,
        authForm: state.ui.authForm
          ? { ...state.ui.authForm, password: '' }
          : state.ui.authForm
      }
    : state.ui;
  return {
    ...state,
    user: sanitizedUser,
    accounts: sanitizedAccounts,
    ui: sanitizedUi
  };
}

function getApiAuthHeaders(extraHeaders = {}, tokenOverride = undefined) {
  const headers = { ...extraHeaders };
  const token = tokenOverride !== undefined ? tokenOverride : _state?.session?.apiToken;
  if (typeof token === 'string' && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

function saveApiTokenForUser(expectedUserId, token) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) return;
  if (!_state?.session?.loggedIn) return;
  if (expectedUserId && _state.session.userId !== expectedUserId) return;
  _state.session = {
    ..._state.session,
    apiToken: cleanToken
  };
  persistStateBeforeEmit(_state);
}

function resetSelfSelectors() {
  if (!_state.ownerScheduleRev) _state.ownerScheduleRev = {};
  _state.ownerScheduleRev.francis = (_state.ownerScheduleRev.francis || 1) + 1;
  _selectorCache.clear();
}

function syncScheduleToServer(userId, entries = []) {
  if (!userId || typeof fetch !== 'function') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  try {
    Promise.resolve(
      fetch(`/api/schedules/${encodeURIComponent(userId)}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: getApiAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ entries: Array.isArray(entries) ? entries : [] })
      })
    ).catch(() => {
      // Offline / unauthenticated fallback: localStorage + Preferences retain latest state
    });
  } catch (_e) {
    // ignore fetch errors in offline or non-origin test environments
  }
}

function ensureScheduleRevs(state) {
  if (!state || typeof state !== 'object') return state;
  if (typeof state.scheduleRev !== 'number') {
    state.scheduleRev = 1;
  }
  if (!state.ownerScheduleRev || typeof state.ownerScheduleRev !== 'object') {
    state.ownerScheduleRev = { francis: 1 };
  }
  if (typeof state.ownerScheduleRev.francis !== 'number') {
    state.ownerScheduleRev.francis = 1;
  }
  for (const f of state.friends || []) {
    if (typeof state.ownerScheduleRev[f.id] !== 'number') {
      state.ownerScheduleRev[f.id] = 1;
    }
  }
  if (typeof state.privacyRev !== 'number') {
    state.privacyRev = 1;
  }
  if (typeof state.proposalsRev !== 'number') {
    state.proposalsRev = 1;
  }
  if (state.user) {
    state.user = sanitizeAccountRecord(state.user);
  }
  if (!state.accounts || typeof state.accounts !== 'object') {
    state.accounts = {};
  }
  for (const [accId, acc] of Object.entries(state.accounts)) {
    if (acc && typeof acc === 'object') {
      if (typeof acc.password === 'string' && acc.password && !_inMemoryCredentialVerifiers.has(accId)) {
        _inMemoryCredentialVerifiers.set(accId, computeLocalVerifier(acc.password));
      }
      state.accounts[accId] = sanitizeAccountRecord(acc);
    }
  }
  const isProdBlankUser = state.dataMode === 'production' && !state.user?.id;
  if (state.user && !isProdBlankUser && !state.accounts[state.user.id || 'francis']) {
    const uid = state.user.id || 'francis';
    state.accounts[uid] = {
      id: uid,
      username: state.user.username || uid,
      email: state.user.email || `${state.user.username || uid}@cnu.edu.ph`,
      firstName: state.user.firstName || 'Francis',
      lastName: state.user.lastName || '',
      name: state.user.name || 'Francis',
      avatarClass: state.user.avatarClass || 'av-ink',
      privacyConfig: state.user.privacyConfig,
      entries: [...(state.user.entries || [])]
    };
    if (state.user.authProvider !== 'google' && !_inMemoryCredentialVerifiers.has(uid)) {
      _inMemoryCredentialVerifiers.set(uid, DEFAULT_DEMO_VERIFIER);
    }
  }
  for (const f of state.friends || []) {
    if (!state.accounts[f.id]) {
      state.accounts[f.id] = {
        id: f.id,
        username: f.username || f.id,
        email: `${f.id}@cnu.edu.ph`,
        firstName: f.firstName,
        lastName: f.lastName || '',
        name: f.name,
        avatarClass: f.avatarClass,
        entries: [...(f.entries || [])]
      };
      if (!_inMemoryCredentialVerifiers.has(f.id)) {
        _inMemoryCredentialVerifiers.set(f.id, DEFAULT_DEMO_VERIFIER);
      }
    }
  }
  return state;
}

function applyPersistedTheme(state) {
  if (!state || typeof state !== 'object') return state;
  const savedTheme = loadThemeMode();
  state.ui = {
    ...(state.ui || {}),
    themeMode: normalizeThemeMode(savedTheme !== 'light' ? savedTheme : state.ui?.themeMode || savedTheme)
  };
  return state;
}

function loadInitialStateSync() {
  const isBrowserProduction = typeof window !== 'undefined' && !isInspectorMode();
  try {
    const raw = storageBridge.getSync(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isBrowserProduction) {
        if (parsed?.dataMode === 'production' && parsed?.session?.apiToken) {
          const migrated = migrateState(parsed);
          migrated.dataMode = 'production';
          return applyPersistedTheme(ensureScheduleRevs(migrated));
        }
        return applyPersistedTheme(ensureScheduleRevs(createProductionCleanState()));
      }
      return applyPersistedTheme(ensureScheduleRevs(migrateState(parsed)));
    }
  } catch (_e) {
    // ignore corrupted storage
  }
  if (isBrowserProduction) {
    return applyPersistedTheme(ensureScheduleRevs(createProductionCleanState()));
  }
  return applyPersistedTheme(ensureScheduleRevs(createSeedState()));
}

/**
 * Synchronous + async persistence with failure detection for rollback (Addendum C §1 & §6)
 */
function persistStateBeforeEmit(state) {
  if (_forcePersistFailure || state.forcePersistFailure) {
    return { ok: false, error: 'Could not save schedule changes. Rolled back.' };
  }
  try {
    // Stamp timestamp to resolve storage races (P1 Fix #6) and strip secrets before persisting
    state._savedAt = Date.now();
    const safeToPersist = sanitizeStateForStorage(state);
    const serialized = JSON.stringify(safeToPersist);
    const syncOk = storageBridge.setSync(STORAGE_KEY, serialized);
    if (!syncOk) {
      return { ok: false, error: 'Could not save schedule changes. Rolled back.' };
    }
    // Also fire async Capacitor Preferences sync in background
    storageBridge.set(STORAGE_KEY, serialized).catch(() => {});
    return { ok: true };
  } catch (_err) {
    return { ok: false, error: 'Could not save schedule changes. Rolled back.' };
  }
}

function notifyListeners(changeEvent = null) {
  scheduleNextTimers();
  if (changeEvent) {
    _lastChangeEvent = changeEvent;
    for (const fn of _scheduleChangeListeners) {
      try {
        fn(changeEvent, _state);
      } catch (_e) {
        // ignore
      }
    }
  }
  for (const fn of _listeners) {
    try {
      fn(_state, changeEvent);
    } catch (_e) {
      // ignore
    }
  }
}

function pushUndoSnapshot(actionName, snapshot, scheduleMeta = null) {
  const undoId = `undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  _undoStack.push({
    id: undoId,
    actionName,
    snapshot: cloneState(snapshot),
    scheduleMeta
  });
  if (_undoStack.length > 10) {
    _undoStack.shift();
  }
  return undoId;
}

/* ==========================================================================
   MEMOIZED SELECTOR CACHE WITH GRANULAR OWNER / DAY INVALIDATION (Addendum C §2)
   ========================================================================== */

const _selectorCache = new Map();

function getOwnerRev(state, ownerId) {
  const id = ownerId === state.user?.id ? 'francis' : ownerId;
  return state.ownerScheduleRev?.[id] ?? 1;
}

function getPersonPrivacySig(state, personId) {
  if (!personId || personId === 'francis' || personId === state.user?.id) {
    const cfg = state.user?.privacyConfig || {};
    return `self:${cfg.globalAudience || 'friends'}:${ state.privacyRev || 1 }`;
  }
  const f = (state.friends || []).find((fr) => fr.id === personId);
  if (!f) return `none:0`;
  return `${f.shareLevel || 'full'}:${f.shareLevelToUser || 'full'}:${f.sharesWithViewer || 'full'}:${f.accessRequested ? 1 : 0}:${f.relationship || 'friends'}`;
}

function getFriendsRevsSig(state) {
  return (state.friends || [])
    .map((f) => `${f.id}@${getOwnerRev(state, f.id)}`)
    .join(',');
}

function getFriendsPrivacySig(state) {
  return (state.friends || [])
    .map((f) => `${f.id}:${getPersonPrivacySig(state, f.id)}`)
    .join(',');
}

function getGroupsMembershipSig(state) {
  return (state.groups || [])
    .map((g) => `${g.id}:${g.name}:${(g.memberIds || []).join('+')}`)
    .join('|');
}

function memoizeSelector({ cacheKey, owners = [], days = null, signature, compute }) {
  const existing = _selectorCache.get(cacheKey);
  if (existing && existing.signature === signature) {
    return existing.value;
  }
  const value = compute();
  _selectorCache.set(cacheKey, {
    cacheKey,
    owners: new Set(owners),
    days: days ? new Set(days) : null,
    signature,
    value,
    computeCount: (existing?.computeCount || 0) + 1
  });
  return value;
}

/**
 * Granular cache invalidation:
 * - A change to Francis's schedule invalidates ONLY selectors whose `owners` include `'francis'`.
 *   It NEVER invalidates `selectPersonStatus(friend)` or `selectFriendsAvailability`.
 * - A change to a friend's schedule invalidates ONLY selectors whose `owners` include that friend.
 */
export function invalidateSelectorsForChange({ ownerId, changedDays = [] } = {}) {
  if (!ownerId) {
    _selectorCache.clear();
    return;
  }
  const normalizedOwner = ownerId === _state?.user?.id ? 'francis' : ownerId;
  const changedDaysSet = Array.isArray(changedDays) && changedDays.length > 0 ? new Set(changedDays) : null;

  for (const [key, entry] of _selectorCache.entries()) {
    if (!entry.owners.has(normalizedOwner)) {
      continue;
    }
    if (changedDaysSet && entry.days && entry.days.size > 0) {
      let dayIntersects = false;
      for (const d of entry.days) {
        if (changedDaysSet.has(d)) {
          dayIntersects = true;
          break;
        }
      }
      if (!dayIntersects) {
        continue;
      }
    }
    _selectorCache.delete(key);
  }
}

export function getSelectorCacheStats() {
  const stats = {};
  for (const [key, entry] of _selectorCache.entries()) {
    stats[key] = entry.computeCount;
  }
  return stats;
}

/* ==========================================================================
   PROPOSAL CONFLICT EVALUATION (V2 §4.3 & Addendum C §4, §7.4)
   ========================================================================== */

function evaluateProposalConflicts(state, { changedOwnerId = null, changedEntryIds = [] } = {}) {
  const proposals = state.proposals || [];
  if (proposals.length === 0) return { conflictDetected: false, conflictWith: null };

  let newlyConflictedTitle = null;
  const changedSet = new Set(changedEntryIds || []);

  for (const prop of proposals) {
    const pIds = prop.participantIds || ['francis'];
    const dayIdx = typeof prop.dayIndex === 'number' ? prop.dayIndex : 1;
    const wStart = prop.windowStart ?? prop.start ?? 0;
    const wEnd = prop.windowEnd ?? prop.end ?? 0;

    let conflictingEntry = null;

    for (const pid of pIds) {
      const person =
        pid === 'francis' || pid === state.user?.id
          ? state.user
          : (state.friends || []).find((f) => f.id === pid);
      if (!person) continue;

      const dayEntries = getEntriesForDay(person, dayIdx);
      for (const entry of dayEntries) {
        if (entry.start < wEnd && entry.end > wStart) {
          if (!conflictingEntry || changedSet.has(entry.id)) {
            conflictingEntry = entry;
          }
        }
      }
    }

    const wasConflicted = Boolean(prop.conflict);
    if (conflictingEntry) {
      const classLabel = conflictingEntry.short || conflictingEntry.code || conflictingEntry.title;
      prop.conflict = true;
      prop.conflictWith = classLabel;
      prop.status = `Conflict with ${classLabel}`;
      if (!wasConflicted || changedSet.has(conflictingEntry.id) || (changedOwnerId && pIds.includes(changedOwnerId))) {
        newlyConflictedTitle = classLabel;
      }
    } else {
      prop.conflict = false;
      prop.conflictWith = null;
      prop.status = 'Suggested';
    }
  }

  state.proposalsRev = (state.proposalsRev || 1) + 1;
  return {
    conflictDetected: Boolean(newlyConflictedTitle),
    conflictWith: newlyConflictedTitle
  };
}

/* ==========================================================================
   SINGLE SCHEDULE WRITE PIPELINE (Addendum C §1, §4, §5, §6)
   ========================================================================== */

function extractEntryDays(entry) {
  if (!entry) return [];
  if (Array.isArray(entry.days) && entry.days.length > 0) {
    return [...entry.days];
  }
  if (typeof entry.day === 'number') {
    return [entry.day];
  }
  if (typeof entry.dayIndex === 'number') {
    return [entry.dayIndex];
  }
  return [];
}

function getOwnerTarget(state, ownerId = 'francis') {
  if (!ownerId || ownerId === 'francis' || ownerId === state.user?.id) {
    return { ownerId: 'francis', person: state.user, isUser: true };
  }
  const friend = (state.friends || []).find((f) => f.id === ownerId);
  return { ownerId, person: friend || null, isUser: false };
}

/**
 * Executes a schedule mutation through the single validated, atomic write pipeline.
 */
function executeScheduleMutation({
  actionName,
  ownerId = 'francis',
  recordUndo = false,
  checkConflictToast = true,
  syncToServer = false,
  mutate
}) {
  const preWriteSnapshot = cloneState(_state);

  const mutationOutcome = mutate(_state);
  if (!mutationOutcome || !mutationOutcome.ok) {
    _state = preWriteSnapshot;
    return mutationOutcome || { ok: false };
  }

  const resolvedTarget = getOwnerTarget(_state, ownerId);
  const actualUserId = resolvedTarget.isUser ? _state.user?.id || ownerId : ownerId;
  const normalizedOwnerId = resolvedTarget.isUser ? 'francis' : ownerId;
  const entryIds = Array.isArray(mutationOutcome.entryIds) ? mutationOutcome.entryIds : [];
  const changedDays = Array.from(new Set(mutationOutcome.changedDays || []))
    .filter((d) => typeof d === 'number' && d >= 0 && d <= 6)
    .sort((a, b) => a - b);

  // Keep isolated account cache in sync with current user's entries
  if (resolvedTarget.isUser && actualUserId && _state.accounts?.[actualUserId]) {
    _state.accounts[actualUserId] = sanitizeAccountRecord({
      ..._state.accounts[actualUserId],
      entries: cloneState(_state.user?.entries || [])
    });
  }

  // Evaluate proposal conflicts
  const conflictCheck = evaluateProposalConflicts(_state, {
    changedOwnerId: normalizedOwnerId,
    changedEntryIds: entryIds
  });

  // Bump scheduleRev and ownerScheduleRev[ownerId]
  _state.scheduleRev = (_state.scheduleRev || 1) + 1;
  if (!_state.ownerScheduleRev) _state.ownerScheduleRev = {};
  _state.ownerScheduleRev[normalizedOwnerId] = (_state.ownerScheduleRev[normalizedOwnerId] || 1) + 1;

  // Persist BEFORE emitting; roll back if persistence fails (Addendum C §1 & §6)
  const persistRes = persistStateBeforeEmit(_state);
  if (!persistRes.ok) {
    _state = preWriteSnapshot;
    const errorToast = persistRes.error || 'Could not save schedule changes. Rolled back.';
    if (_errorToastHandler) {
      try {
        _errorToastHandler(errorToast);
      } catch (_e) {}
    }
    return {
      ok: false,
      rolledBack: true,
      error: errorToast,
      toast: errorToast
    };
  }

  if (syncToServer && resolvedTarget.person) {
    syncScheduleToServer(actualUserId, resolvedTarget.person.entries || []);
  }

  if (recordUndo) {
    pushUndoSnapshot(actionName, preWriteSnapshot, {
      ownerId: normalizedOwnerId,
      actualUserId,
      syncToServer,
      entryIds,
      changedDays
    });
  }

  const changeEvent = {
    ownerId: normalizedOwnerId,
    entryIds,
    rev: _state.scheduleRev,
    changedDays
  };

  // Invalidate only selectors whose inputs changed
  invalidateSelectorsForChange(changeEvent);

  // Emit single change event & recompute boundary timer
  notifyListeners(changeEvent);

  const conflictToast =
    checkConflictToast && conflictCheck.conflictDetected
      ? 'Your new class overlaps a suggested time.'
      : null;

  return {
    ...mutationOutcome,
    ok: true,
    changeEvent,
    rev: _state.scheduleRev,
    conflictDetected: conflictCheck.conflictDetected,
    conflictWith: conflictCheck.conflictWith,
    conflictToast,
    toast: conflictToast || mutationOutcome.toast || null
  };
}

/**
 * 1. addEntry — Single write path to add a schedule entry
 */
export function addEntry(payload = {}) {
  const ownerId = payload.ownerId || _state.user?.id || 'francis';
  const { person, isUser } = getOwnerTarget(_state, ownerId);
  if (!person) return { ok: false, errors: { title: 'Person not found' } };

  const activity = payload.activity ?? payload.title ?? _state.ui.classForm?.activity ?? '';
  const room = payload.room ?? payload.detail ?? _state.ui.classForm?.room ?? '';
  const rawDays =
    payload.days ??
    (typeof payload.day === 'number'
      ? [payload.day]
      : typeof payload.dayIndex === 'number'
      ? [payload.dayIndex]
      : _state.ui.classForm?.days ?? [0]);
  const days = Array.isArray(rawDays) ? rawDays : [rawDays];
  const startInput = payload.starts ?? payload.start ?? _state.ui.classForm?.starts;
  const endInput = payload.ends ?? payload.end ?? _state.ui.classForm?.ends;
  const repeat = payload.repeat || _state.ui.classForm?.repeat || 'weekly';
  const notes = String(payload.notes ?? _state.ui.classForm?.notes ?? '').trim();

  const validation = validateClassEntry(
    {
      id: null,
      activity,
      days,
      start: startInput,
      end: endInput,
      repeat
    },
    person.entries || []
  );

  if (!validation.valid) {
    return { ok: false, errors: validation.errors };
  }

  const rawInputTitle = String(activity || '').trim();
  const explicitRoom = extractCleanRoomLocation(room || '');
  const parsedTitle = parseScheduleTitle(
    explicitRoom && !rawInputTitle.includes('(') ? `${rawInputTitle} (${explicitRoom})` : rawInputTitle
  );
  const cleanDetail = explicitRoom || extractCleanRoomLocation(parsedTitle.detail || '');

  return executeScheduleMutation({
    actionName: 'addEntry',
    ownerId,
    recordUndo: true,
    checkConflictToast: true,
    syncToServer: true,
    mutate: (draftState) => {
      const target = getOwnerTarget(draftState, ownerId).person;
      const createdIds = [];
      for (const dIdx of days) {
        const newId =
          days.length === 1 && payload.id
            ? String(payload.id)
            : `${ownerId}_${Date.now()}_${dIdx}_${Math.random().toString(36).slice(2, 5)}`;
        createdIds.push(newId);
        target.entries.push({
          id: newId,
          ownerId: target.id,
          kind: 'class',
          title: parsedTitle.title,
          short: parsedTitle.short,
          detail: cleanDetail,
          code: parsedTitle.short,
          room: cleanDetail,
          day: dIdx,
          dayIndex: dIdx,
          days: [dIdx],
          start: validation.parsed.startMins,
          end: validation.parsed.endMins,
          repeat,
          notes,
          source: 'manual'
        });
      }
      if (isUser) {
        draftState.session.onboarding = false;
        draftState.ui.highlightClassId = createdIds[0] || null;
        draftState.ui.classFormDirty = false;
      }
      return {
        ok: true,
        classId: createdIds[0] || null,
        entryIds: createdIds,
        changedDays: [...days],
        returnTo: draftState.ui.classFormReturnTo || '8',
        toast: `Added ${parsedTitle.short}`,
        canUndo: true
      };
    }
  });
}

/**
 * 2. updateEntry — Single write path to edit an existing schedule entry
 *    Recomputes both the old and the new days (Addendum C §6).
 */
export function updateEntry(payload = {}) {
  const ownerId = payload.ownerId || _state.user?.id || 'francis';
  const { person, isUser } = getOwnerTarget(_state, ownerId);
  if (!person) return { ok: false, errors: { title: 'Person not found' } };

  const entryId = payload.id || payload.entryId || payload.classId || _state.ui.editingClassId;
  const existingEntry = (person.entries || []).find((e) => e.id === entryId);
  if (!existingEntry) {
    return { ok: false, errors: { title: 'Class entry not found' } };
  }

  const oldDays = extractEntryDays(existingEntry);
  const activity = payload.activity ?? payload.title ?? _state.ui.classForm?.activity ?? existingEntry.title;
  const room = payload.room ?? payload.detail ?? _state.ui.classForm?.room ?? existingEntry.detail ?? '';
  const rawDays =
    payload.days ??
    (typeof payload.day === 'number'
      ? [payload.day]
      : typeof payload.dayIndex === 'number'
      ? [payload.dayIndex]
      : _state.ui.classForm?.days ?? oldDays);
  const newDays = Array.isArray(rawDays) ? rawDays : [rawDays];
  const startInput = payload.starts ?? payload.start ?? _state.ui.classForm?.starts ?? existingEntry.start;
  const endInput = payload.ends ?? payload.end ?? _state.ui.classForm?.ends ?? existingEntry.end;
  const repeat = payload.repeat || _state.ui.classForm?.repeat || existingEntry.repeat || 'weekly';
  const notes = String(payload.notes ?? _state.ui.classForm?.notes ?? existingEntry.notes ?? '').trim();

  const validation = validateClassEntry(
    {
      id: entryId,
      activity,
      days: newDays,
      start: startInput,
      end: endInput,
      repeat
    },
    person.entries || []
  );

  if (!validation.valid) {
    return { ok: false, errors: validation.errors };
  }

  const rawInputTitle = String(activity || '').trim();
  const explicitRoom = extractCleanRoomLocation(room || '');
  const parsedTitle = parseScheduleTitle(
    explicitRoom && !rawInputTitle.includes('(') ? `${rawInputTitle} (${explicitRoom})` : rawInputTitle
  );
  const cleanDetail = explicitRoom || extractCleanRoomLocation(parsedTitle.detail || '');

  return executeScheduleMutation({
    actionName: 'updateEntry',
    ownerId,
    recordUndo: true,
    checkConflictToast: true,
    syncToServer: true,
    mutate: (draftState) => {
      const target = getOwnerTarget(draftState, ownerId).person;
      const targetEntry = (target.entries || []).find((e) => e.id === entryId);
      if (!targetEntry) return { ok: false };

      targetEntry.title = parsedTitle.title;
      targetEntry.short = parsedTitle.short;
      targetEntry.detail = cleanDetail;
      targetEntry.code = parsedTitle.short;
      targetEntry.room = cleanDetail;
      targetEntry.days = [...newDays];
      targetEntry.day = newDays[0];
      targetEntry.dayIndex = newDays[0];
      targetEntry.start = validation.parsed.startMins;
      targetEntry.end = validation.parsed.endMins;
      targetEntry.repeat = repeat;
      targetEntry.notes = notes;

      if (isUser) {
        draftState.ui.highlightClassId = entryId;
        draftState.ui.classFormDirty = false;
      }

      return {
        ok: true,
        classId: entryId,
        entryIds: [entryId],
        changedDays: [...oldDays, ...newDays],
        returnTo: draftState.ui.classFormReturnTo || '8',
        toast: `Saved ${parsedTitle.short}`,
        canUndo: true
      };
    }
  });
}

/**
 * 3. deleteEntry — Single write path to delete a schedule entry (with Undo support)
 */
export function deleteEntry(payload = {}) {
  const ownerId = payload.ownerId || _state.user?.id || 'francis';
  const { person, isUser } = getOwnerTarget(_state, ownerId);
  if (!person) return { ok: false, error: 'Person not found' };

  const entryId = payload.id || payload.entryId || payload.classId || _state.ui.editingClassId;
  const existing = (person.entries || []).find((e) => e.id === entryId);
  if (!existing) {
    return { ok: false, error: 'Class entry not found' };
  }

  const oldDays = extractEntryDays(existing);

  return executeScheduleMutation({
    actionName: 'deleteEntry',
    ownerId,
    recordUndo: true,
    checkConflictToast: false,
    syncToServer: true,
    mutate: (draftState) => {
      const target = getOwnerTarget(draftState, ownerId).person;
      target.entries = (target.entries || []).filter((e) => e.id !== entryId);
      if (isUser) {
        draftState.ui.classFormDirty = false;
      }
      return {
        ok: true,
        classId: entryId,
        entryIds: [entryId],
        changedDays: oldDays,
        returnTo: draftState.ui.classFormReturnTo || '8',
        toast: `Deleted ${existing.short || existing.code || existing.title}`,
        canUndo: true
      };
    }
  });
}

/**
 * 4. importEntries — Single write path for OCR timetable save (Screen 4 -> 29)
 */
export function importEntries(payload = {}) {
  const ownerId = payload.ownerId || _state.user?.id || 'francis';
  const drafts = payload.drafts || _state.ocrDrafts || [];

  if (!canSaveOcrDrafts(drafts)) {
    return {
      ok: false,
      error: 'Please review all flagged classes before saving.'
    };
  }

  const targetPerson = getOwnerTarget(_state, ownerId)?.person;
  const existingEntries = targetPerson?.entries || [];
  // Strategy: explicit payload.strategy ('merge' | 'replace'), defaulting to 'replace' during onboarding or empty schedule, else 'merge' (P1 Fix #8)
  const strategy = payload.strategy || ((existingEntries.length === 0 || _state.session?.onboarding) ? 'replace' : 'merge');
  const allowOverlaps = Boolean(payload.allowOverlaps);

  // Validate each draft row with intra-batch collision detection and existing entry collision check
  const acceptedBatchEntries = [];
  for (const d of drafts) {
    const daysList = Array.isArray(d.days) && d.days.length > 0 ? d.days : [typeof d.day === 'number' ? d.day : 0];
    const baseToCheck = allowOverlaps
      ? []
      : strategy === 'merge'
      ? [...existingEntries, ...acceptedBatchEntries]
      : [...acceptedBatchEntries];

    const check = validateClassEntry(
      {
        id: d.id,
        activity: d.title || d.short || d.code,
        days: daysList,
        start: d.start,
        end: d.end,
        repeat: d.repeat || 'weekly'
      },
      baseToCheck
    );
    if (!check.valid) {
      return {
        ok: false,
        errors: check.errors,
        error: Object.values(check.errors)[0] || 'Invalid imported class entry'
      };
    }

    // Record accepted entries in this batch for collision checking against subsequent batch entries
    for (const dayIdx of daysList) {
      acceptedBatchEntries.push({
        id: d.id || `batch-${acceptedBatchEntries.length}`,
        day: dayIdx,
        dayIndex: dayIdx,
        days: [dayIdx],
        start: d.start,
        end: d.end
      });
    }
  }

  const oldDays = strategy === 'replace' ? (targetPerson?.entries || []).flatMap((e) => extractEntryDays(e)) : [];

  return executeScheduleMutation({
    actionName: 'importEntries',
    ownerId,
    recordUndo: true,
    checkConflictToast: true,
    syncToServer: true,
    mutate: (draftState) => {
      const expandedEntries = [];
      const entryIds = [];
      const newDays = [];
      let seq = 1;

      for (const d of drafts) {
        const daysList = Array.isArray(d.days) && d.days.length > 0 ? d.days : [typeof d.day === 'number' ? d.day : 0];
        const parsed = parseScheduleTitle(d.title || d.short || d.code || 'Class');
        for (const dayIdx of daysList) {
          const id = `${ownerId}-ocr-${seq++}`;
          entryIds.push(id);
          newDays.push(dayIdx);
          expandedEntries.push({
            id,
            ownerId,
            kind: 'class',
            title: parsed.title,
            short: d.short || parsed.short,
            detail: d.detail !== undefined ? d.detail : parsed.detail,
            code: d.short || parsed.short,
            room: d.detail !== undefined ? d.detail : parsed.detail,
            day: dayIdx,
            dayIndex: dayIdx,
            days: [dayIdx],
            start: d.start,
            end: d.end,
            repeat: d.repeat || 'weekly',
            notes: d.notes || '',
            source: 'ocr'
          });
        }
      }

      const target = getOwnerTarget(draftState, ownerId).person;
      if (strategy === 'replace') {
        target.entries = expandedEntries;
      } else {
        target.entries = [...(target.entries || []), ...expandedEntries];
      }

      if (ownerId === 'francis' || ownerId === draftState.user?.id) {
        draftState.session.onboarding = false;
      }

      return {
        ok: true,
        entryIds,
        changedDays: [...oldDays, ...newDays],
        groupedCount: drafts.length,
        count: expandedEntries.length,
        nextScreen: '29',
        toast: `Saved ${expandedEntries.length} classes`,
        canUndo: true
      };
    }
  });
}

/**
 * 5. applySimulatedChange — Single write path for Dev Menu friend schedule change
 *    (Addendum B §4 & Addendum C §1, §5)
 */
export function applySimulatedChange(payload = {}) {
  const friendId = payload.friendId || payload.ownerId || 'gian';
  const friend = (_state.friends || []).find((f) => f.id === friendId);
  if (!friend) return { ok: false, error: 'Friend not found' };

  const currentNow = now();

  return executeScheduleMutation({
    actionName: 'applySimulatedChange',
    ownerId: friend.id,
    recordUndo: true,
    checkConflictToast: true,
    mutate: (draftState) => {
      const targetFriend = (draftState.friends || []).find((f) => f.id === friendId);
      if (!targetFriend) return { ok: false };

      let targetEntry = null;
      if (payload.entryId) {
        targetEntry = (targetFriend.entries || []).find((e) => e.id === payload.entryId);
      }
      if (!targetEntry) {
        targetEntry = (targetFriend.entries || []).find(
          (e) =>
            (e.day === 0 || (Array.isArray(e.days) && e.days.includes(0))) &&
            (e.title.includes('Information Management') || e.short?.includes('Information Management'))
        );
      }
      if (!targetEntry && (targetFriend.entries || []).length > 0) {
        targetEntry = targetFriend.entries[0];
      }

      const oldDays = targetEntry ? extractEntryDays(targetEntry) : [0];
      const newDay = typeof payload.day === 'number' ? payload.day : oldDays[0] ?? 0;

      let detailText = 'Updated Monday schedule';
      const changedIds = [];

      if (targetEntry) {
        changedIds.push(targetEntry.id);
        targetEntry.day = newDay;
        targetEntry.dayIndex = newDay;
        targetEntry.days = [newDay];

        if (typeof payload.start === 'number' && typeof payload.end === 'number') {
          targetEntry.start = payload.start;
          targetEntry.end = payload.end;
        } else if (targetEntry.start === 14 * 60 && targetEntry.end === 15 * 60 + 30) {
          targetEntry.start = 13 * 60 + 30;
          targetEntry.end = 15 * 60;
        } else {
          targetEntry.start = 14 * 60;
          targetEntry.end = 15 * 60 + 30;
        }
        detailText = `Moved ${targetEntry.short || targetEntry.title} (${WEEKDAY_SHORT[newDay] || 'Mon'}) to ${formatRange(targetEntry.start, targetEntry.end)}`;
      }

      targetFriend.updatedAgo = 'Updated just now';
      const isPriv =
        targetFriend.shareLevel === 'none' ||
        targetFriend.sharesWithViewer === 'none' ||
        targetFriend.shareLevelToUser === 'private' ||
        targetFriend.shareLevelToUser === 'none';

      const newNotif = {
        id: `notif_sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'schedule_update',
        type: 'schedule_updated',
        personId: targetFriend.id,
        name: targetFriend.name,
        firstName: targetFriend.firstName,
        username: targetFriend.username,
        initials: targetFriend.initials,
        avatarClass: targetFriend.avatarClass,
        title: `${targetFriend.firstName} updated his schedule`,
        detail: detailText,
        timeAgo: 'Just now',
        timestamp: currentNow.epochMs,
        unread: true,
        bucket: 'TODAY',
        canView: !isPriv
      };
      draftState.notifications.unshift(newNotif);

      return {
        ok: true,
        entryIds: changedIds,
        changedDays: [...oldDays, newDay],
        notification: newNotif,
        toast: `${targetFriend.firstName} updated his schedule`
      };
    }
  });
}

/* ==========================================================================
   SELECTORS (Pure memoized derived views — Addendum C §2)
   ========================================================================== */

export function selectFriendById(state, friendId) {
  if (!friendId) return state.friends[0] || null;
  if (friendId === 'francis' || friendId === state.user.id) return state.user;
  return (
    state.friends.find((f) => f.id === friendId) ||
    state.incomingRequests.find((r) => r.id === friendId || r.personId === friendId) ||
    (state.directoryPeople || []).find((p) => p.id === friendId) ||
    null
  );
}

/**
 * Memoized per-person status selector: status(person, now, viewer).
 * - For a friend, depends ONLY on that friend's schedule rev, privacy, and clock minute.
 * - A change to Francis's schedule NEVER invalidates or recomputes any friend's status.
 */
export function selectPersonStatus(state, personId, currentNow = now()) {
  const isSelf = !personId || personId === 'francis' || personId === state.user?.id;
  const resolvedId = isSelf ? 'francis' : personId;
  const person = isSelf ? state.user : selectFriendById(state, resolvedId);
  if (!person) return null;

  const ownerRev = getOwnerRev(state, resolvedId);
  const privSig = getPersonPrivacySig(state, resolvedId);
  const signature = `${ownerRev}|${privSig}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `personStatus:${resolvedId}`,
    owners: [resolvedId],
    days: null,
    signature,
    compute: () => status(person, currentNow, isSelf ? 'self' : state.user.id, state.groups)
  });
}

/**
 * Memoized Friends Availability & Group Counts selector (Addendum B §4 + Addendum C §2, §4, §7.3).
 * - Depends ONLY on friends' schedules, friends' privacy, group memberships, groupFilter, and clockMinute.
 * - Does NOT include 'francis' in `owners`: when only Francis's schedule changes,
 *   this selector is NOT invalidated and returns the exact same object reference (`===`).
 */
export function selectFriendsAvailability(state, currentNow = now(), groupFilter = 'All') {
  const filterKey = String(groupFilter || 'All').toLowerCase();
  const friendIds = (state.friends || []).map((f) => f.id);
  const signature = `${getFriendsRevsSig(state)}|${getFriendsPrivacySig(state)}|${getGroupsMembershipSig(state)}|${filterKey}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `friendsAvailability:${filterKey}`,
    owners: friendIds,
    days: null,
    signature,
    compute: () => {
      let friendsList = (state.friends || []).filter((f) => f.relationship !== 'blocked');

      let activeGroup = null;
      if (groupFilter && filterKey !== 'all') {
        activeGroup = (state.groups || []).find(
          (g) => g.name.toLowerCase() === filterKey || g.id.toLowerCase() === filterKey
        );
        if (activeGroup) {
          friendsList = friendsList.filter((f) => activeGroup.memberIds.includes(f.id));
        }
      }

      const enriched = friendsList.map((friend) => ({
        friend,
        status: selectPersonStatus(state, friend.id, currentNow)
      }));

      const nonPrivate = enriched.filter((item) => item.status.state !== 'private');

      const freeNow = nonPrivate
        .filter((item) => item.status.state === 'free')
        .sort((a, b) => (b.status.remainingMinutes || 0) - (a.status.remainingMinutes || 0));

      const busyNow = nonPrivate
        .filter((item) => item.status.state === 'busy')
        .sort((a, b) => (a.status.remainingMinutes || 0) - (b.status.remainingMinutes || 0));

      const privateFriends = enriched.filter((item) => item.status.state === 'private');

      let nextFriendToBecomeFree = null;
      if (freeNow.length === 0 && busyNow.length > 0) {
        const firstBusy = busyNow[0];
        if (firstBusy && typeof firstBusy.status.untilMinutes === 'number') {
          nextFriendToBecomeFree = {
            friend: firstBusy.friend,
            atMinutes: firstBusy.status.untilMinutes,
            atFormatted: formatTime12(firstBusy.status.untilMinutes)
          };
        }
      }

      const allFriendsEnriched = (state.friends || []).map((f) => ({
        friend: f,
        status: selectPersonStatus(state, f.id, currentNow)
      }));

      const groupStats = {};
      for (const g of state.groups || []) {
        const members = allFriendsEnriched.filter(
          (item) => g.memberIds.includes(item.friend.id) && item.status.state !== 'private'
        );
        const freeMembers = members.filter((item) => item.status.state === 'free');
        groupStats[g.id] = {
          id: g.id,
          name: g.name,
          totalCount: members.length,
          freeCount: freeMembers.length
        };
      }

      return {
        allEnriched: enriched,
        nonPrivate,
        freeNow,
        busyNow,
        privateFriends,
        totalNonPrivateCount: nonPrivate.length,
        freeNowCount: freeNow.length,
        busyNowCount: busyNow.length,
        privateCount: privateFriends.length,
        activeGroup,
        nextFriendToBecomeFree,
        groupStats
      };
    }
  });
}

function computeRibbonSegmentsForDay(person, dayIndex) {
  const totalSpan = DAY_WINDOW_END - DAY_WINDOW_START; // 840 mins (7:00..21:00)
  const busySpans = getMergedBusySpans(person, dayIndex, DAY_WINDOW_START, DAY_WINDOW_END);
  const segments = [];
  let cursor = DAY_WINDOW_START;

  for (const span of busySpans) {
    if (span.start > cursor) {
      const dur = span.start - cursor;
      segments.push({
        type: 'free',
        start: cursor,
        end: span.start,
        widthPct: (dur / totalSpan) * 100,
        label: dur >= 120 ? 'Free' : ''
      });
    }
    const dur = span.end - span.start;
    const firstEntry = span.entries?.[0];
    const shortCode = (firstEntry?.short || firstEntry?.code || 'Busy').split(/\s+/)[0].slice(0, 6);
    segments.push({
      type: 'busy',
      start: span.start,
      end: span.end,
      widthPct: (dur / totalSpan) * 100,
      label: dur >= 60 ? shortCode : ''
    });
    cursor = Math.max(cursor, span.end);
  }

  if (cursor < DAY_WINDOW_END) {
    const dur = DAY_WINDOW_END - cursor;
    segments.push({
      type: 'free',
      start: cursor,
      end: DAY_WINDOW_END,
      widthPct: (dur / totalSpan) * 100,
      label: dur >= 120 ? 'Free' : ''
    });
  }

  return segments;
}

/**
 * Memoized `yourDay` selector (Addendum C §2 & §4):
 * Computes Francis's ribbon, free windows, "NEXT FREE" label, and hero "Free until" wording.
 */
export function selectYourDay(state, currentNow = now(), dayIndex = currentNow.dayIndex) {
  const resolvedDay = typeof dayIndex === 'number' ? dayIndex : currentNow.dayIndex;
  const francisRev = getOwnerRev(state, 'francis');
  const signature = `${francisRev}|${resolvedDay}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `yourDay:${resolvedDay}`,
    owners: ['francis'],
    days: [resolvedDay],
    signature,
    compute: () => {
      const userStatus =
        resolvedDay === currentNow.dayIndex
          ? selectPersonStatus(state, 'francis', currentNow)
          : status(state.user, { ...currentNow, dayIndex: resolvedDay, minutes: DAY_WINDOW_START }, 'self', state.groups);

      const dayEntries = getEntriesForDay(state.user, resolvedDay);
      const freeIntervals = computeFreeIntervals(state.user, resolvedDay, DAY_WINDOW_START, DAY_WINDOW_END);
      const refMinutes = resolvedDay === currentNow.dayIndex ? currentNow.minutes : DAY_WINDOW_START;

      const upcomingFree = freeIntervals.find(
        (iv) => iv.end > refMinutes && iv.end - Math.max(iv.start, refMinutes) >= 30
      );

      const nextFreeLabel = upcomingFree
        ? `Next free ${formatCompactRange(upcomingFree.start, upcomingFree.end)}`
        : 'Free today';

      let yourDaySubText = '';
      if (userStatus.state === 'busy') {
        yourDaySubText = `${userStatus.currentEntry?.short || userStatus.currentEntry?.code || 'Busy'} · Ends ${userStatus.untilFormatted}`;
      } else if (userStatus.nextEntry) {
        const detailSuffix = userStatus.nextEntry.detail ? ` · ${userStatus.nextEntry.detail}` : '';
        yourDaySubText = `${userStatus.nextEntry.short || userStatus.nextEntry.code} · ${formatTime12(userStatus.nextEntry.start).replace(' AM', '').replace(' PM', '')}–${formatTime12(userStatus.nextEntry.end)}${detailSuffix}`;
      } else {
        yourDaySubText = userStatus.statusText || 'Free for the rest of the day';
      }

      // Hero "Free until" wording that depends on Francis's "next free" (Addendum C §4)
      let heroFreeUntilText = '';
      if (userStatus.state === 'free') {
        heroFreeUntilText = userStatus.statusText || 'Free for the rest of the day';
      } else if (upcomingFree) {
        heroFreeUntilText = `You're free ${formatCompactRange(upcomingFree.start, upcomingFree.end)} (until ${formatTime12(upcomingFree.end)})`;
      } else {
        heroFreeUntilText = `Busy until ${userStatus.untilFormatted || 'later'}`;
      }

      const totalSpan = DAY_WINDOW_END - DAY_WINDOW_START;
      const nowPct = Math.max(0, Math.min(100, ((currentNow.minutes - DAY_WINDOW_START) / totalSpan) * 100));
      const ribbonSegments = computeRibbonSegmentsForDay(state.user, resolvedDay);

      return {
        dayIndex: resolvedDay,
        userStatus,
        dayEntries,
        freeIntervals,
        upcomingFree,
        nextFreeLabel,
        yourDaySubText,
        heroFreeUntilText,
        ribbonSegments,
        nowPct,
        hasClasses: (state.user.entries || []).length > 0
      };
    }
  });
}

export const selectUserDayStatus = selectYourDay;

/**
 * Memoized `bestWindowForMostPeople` selector (Now mint card — Addendum C §2 & §4)
 */
export function selectBestWindowForMostPeople(state, currentNow = now()) {
  const friendIds = (state.friends || []).map((f) => f.id);
  const signature = `${getOwnerRev(state, 'francis')}|${getFriendsRevsSig(state)}|${getFriendsPrivacySig(state)}|${state.proposalsRev || 1}|${state.activeProposalId || ''}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: 'bestWindowForMostPeople',
    owners: ['francis', ...friendIds],
    days: [currentNow.dayIndex],
    signature,
    compute: () => {
      const best = bestWindowForMostPeople(state.user, state.friends, currentNow.dayIndex, state.groups, currentNow);
      if (!best) return null;

      const matchingProposal =
        (state.proposals || []).find(
          (p) =>
            p.dayIndex === best.dayIndex &&
            p.windowStart === best.window.start &&
            p.windowEnd === best.window.end
        ) ||
        (state.proposals || []).find((p) => p.id === state.activeProposalId) ||
        null;

      const suggestLabel = matchingProposal?.conflict
        ? `Conflict with ${matchingProposal.conflictWith}`
        : matchingProposal &&
          matchingProposal.dayIndex === best.dayIndex &&
          matchingProposal.windowStart === best.window.start &&
          matchingProposal.windowEnd === best.window.end
        ? 'Suggested'
        : 'Suggest →';

      return {
        ...best,
        matchingProposal,
        suggestLabel
      };
    }
  });
}

export const selectNowBestWindow = selectBestWindowForMostPeople;

function buildParticipantColumnModel(person, dayIndex, viewerId) {
  const isSelf = person.id === 'francis' || person.id === viewerId;
  const isPrivate =
    !isSelf &&
    (person.shareLevel === 'none' ||
      person.sharesWithViewer === 'none' ||
      person.shareLevelToUser === 'private' ||
      person.shareLevelToUser === 'none');

  if (isPrivate) {
    return {
      personId: person.id,
      name: isSelf ? 'You' : person.firstName,
      isSelf,
      isPrivate: true,
      busyBlocks: [],
      freeBlocks: []
    };
  }

  const canvasStart = DAY_WINDOW_START;
  const canvasSpan = DAY_WINDOW_END - DAY_WINDOW_START;
  const entries = getEntriesForDay(person, dayIndex);
  const freeList = computeFreeIntervals(person, dayIndex, canvasStart, DAY_WINDOW_END);

  const busyBlocks = entries
    .map((e) => {
      const s = Math.max(canvasStart, e.start);
      const end = Math.min(DAY_WINDOW_END, e.end);
      if (end <= s) return null;
      return {
        id: e.id,
        title: e.short || e.code || e.title,
        fullTitle: e.title,
        start: s,
        end,
        topPct: ((s - canvasStart) / canvasSpan) * 100,
        heightPct: ((end - s) / canvasSpan) * 100
      };
    })
    .filter(Boolean);

  const freeBlocks = freeList
    .filter((f) => f.end - f.start >= 30)
    .map((f) => {
      const s = Math.max(canvasStart, f.start);
      const end = Math.min(DAY_WINDOW_END, f.end);
      if (end <= s) return null;
      return {
        id: `free_${person.id}_${dayIndex}_${s}_${end}`,
        start: s,
        end,
        topPct: ((s - canvasStart) / canvasSpan) * 100,
        heightPct: ((end - s) / canvasSpan) * 100
      };
    })
    .filter(Boolean);

  return {
    personId: person.id,
    name: isSelf ? 'You' : person.firstName,
    isSelf,
    isPrivate: false,
    busyBlocks,
    freeBlocks
  };
}

function formatFriendNamesList(participants, userId = 'francis') {
  const names = (participants || [])
    .filter((p) => p.id !== 'francis' && p.id !== userId)
    .map((p) => p.firstName || p.name);
  if (names.length === 0) return 'friends';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Memoized `overlap(participants, day)` selector (Addendum C §2 & §4)
 */
export function selectOverlap(state, rawParticipantIds = null, rawDayIndex = null, currentNow = now()) {
  const dayIndex =
    typeof rawDayIndex === 'number'
      ? rawDayIndex
      : typeof state.ui.overlapDayIndex === 'number'
      ? state.ui.overlapDayIndex
      : currentNow.dayIndex;

  const baseIds =
    Array.isArray(rawParticipantIds) && rawParticipantIds.length > 0
      ? rawParticipantIds
      : state.ui.overlapParticipantIds?.length
      ? state.ui.overlapParticipantIds
      : ['francis', 'gian', 'danica'];

  const hasFriends = (state.friends || []).length > 0;
  const participantIds = baseIds.includes('francis') ? [...baseIds] : ['francis', ...baseIds];
  const participants = participantIds
    .map((id) => (id === 'francis' || id === state.user.id ? state.user : state.friends.find((f) => f.id === id)))
    .filter(Boolean);
  const friendParticipants = participants.filter((p) => p.id !== 'francis' && p.id !== state.user.id);
  const isSolo = !hasFriends || friendParticipants.length === 0;

  const normalizedIds = participants.map((p) => p.id);
  const selWin = state.ui.selectedOverlapWindow;
  const selWinSig =
    selWin && selWin.dayIndex === dayIndex ? `${selWin.start}-${selWin.end}` : 'best';

  const signature = `${normalizedIds.map((id) => getOwnerRev(state, id)).join(',')}|${normalizedIds
    .map((id) => getPersonPrivacySig(state, id))
    .join(',')}|${dayIndex}|${selWinSig}|${state.proposalsRev || 1}|${state.activeProposalId || ''}|${hasFriends ? 1 : 0}`;

  return memoizeSelector({
    cacheKey: `overlap:${normalizedIds.join(',')}:${dayIndex}`,
    owners: normalizedIds,
    days: [dayIndex],
    signature,
    compute: () => {
      const columns = participants.map((p) => buildParticipantColumnModel(p, dayIndex, state.user.id));
      const weekDates = getWeekDates(currentNow);
      const dayMeta = weekDates[dayIndex] || weekDates[currentNow.dayIndex] || weekDates[0];

      if (isSolo) {
        return {
          dayIndex,
          dayMeta,
          weekDates,
          currentNow,
          hasFriends,
          isSolo: true,
          participants,
          participantIds: normalizedIds,
          overlapResult: {
            windows: [],
            intervals: [],
            bestWindow: null,
            selectedWindow: null,
            activeParticipants: participants,
            privateParticipants: [],
            flaggedPrivate: []
          },
          windows: [],
          bestWindow: null,
          selectedWindow: null,
          columns,
          friendNamesText: 'friends',
          suggestButtonLabel: '',
          hasPrivateParticipant: false,
          firstPrivateParticipant: null,
          nextDayFallback: null,
          activeProposal: null
        };
      }

      const rawResult = overlap(participants, dayIndex, {
        viewerId: state.user.id,
        groups: state.groups
      });

      const bestWindow = rawResult.bestWindow;

      // Addendum C §4: If the previously selected window disappears, fall back to the new bestWindow, or null
      let selectedWindow = bestWindow;
      if (selWin && selWin.dayIndex === dayIndex) {
        const stillExists = rawResult.windows.find(
          (w) => w.start === selWin.start && w.end === selWin.end
        );
        selectedWindow = stillExists || bestWindow || null;
      }

      const normalizedResult = {
        ...rawResult,
        intervals: rawResult.windows,
        flaggedPrivate: rawResult.privateParticipants,
        selectedWindow
      };

      const nextDayFallback =
        rawResult.windows.length === 0
          ? findNextDayWithOverlap(participants, dayIndex, {
              viewerId: state.user.id,
              groups: state.groups
            })
          : null;

      // Find proposal relevant to this day & participant set
      const dayProposals = (state.proposals || []).filter((p) => p.dayIndex === dayIndex);
      const activeProposal =
        dayProposals.find((p) => p.conflict) ||
        dayProposals.find((p) => p.id === state.activeProposalId) ||
        dayProposals[dayProposals.length - 1] ||
        null;

      const friendNamesText = formatFriendNamesList(rawResult.activeParticipants, state.user.id);
      let suggestButtonLabel = 'No shared free time';
      if (activeProposal?.conflict) {
        suggestButtonLabel = activeProposal.status || `Conflict with ${activeProposal.conflictWith}`;
      } else if (
        activeProposal &&
        selectedWindow &&
        activeProposal.windowStart === selectedWindow.start &&
        activeProposal.windowEnd === selectedWindow.end
      ) {
        suggestButtonLabel = 'Suggested';
      } else if (selectedWindow) {
        suggestButtonLabel = `Suggest ${formatTime12(selectedWindow.start)} to ${friendNamesText}`;
      }

      return {
        dayIndex,
        dayMeta,
        weekDates,
        currentNow,
        hasFriends,
        isSolo: false,
        participants,
        participantIds: normalizedIds,
        overlapResult: normalizedResult,
        windows: rawResult.windows,
        bestWindow,
        selectedWindow,
        columns,
        friendNamesText,
        suggestButtonLabel,
        hasPrivateParticipant: rawResult.privateParticipants.length > 0,
        firstPrivateParticipant: rawResult.privateParticipants[0] || null,
        nextDayFallback,
        activeProposal
      };
    }
  });
}

export function selectOverlapViewData(state, currentNow = now()) {
  return selectOverlap(state, state.ui.overlapParticipantIds, state.ui.overlapDayIndex, currentNow);
}

/**
 * Memoized `groupNextAllFree(group)` selector for Screen 10 (Addendum C §2 & §4)
 */
export function selectGroupNextAllFree(state, groupId = null, currentNow = now()) {
  const resolvedGroupId = groupId || state.ui.activeGroupId || state.groups?.[0]?.id || 'kalbo';
  const group = (state.groups || []).find((g) => g.id === resolvedGroupId) || state.groups?.[0] || null;
  if (!group) return null;

  const memberIds = group.memberIds || [];
  const ownerList = ['francis', ...memberIds];
  const signature = `${ownerList.map((id) => getOwnerRev(state, id)).join(',')}|${memberIds
    .map((id) => getPersonPrivacySig(state, id))
    .join(',')}|${group.name}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `groupNextAllFree:${group.id}`,
    owners: ownerList,
    days: [currentNow.dayIndex],
    signature,
    compute: () => {
      const members = memberIds
        .map((id) => state.friends.find((f) => f.id === id))
        .filter(Boolean);

      const enrichedMembers = members.map((friend) => ({
        friend,
        status: selectPersonStatus(state, friend.id, currentNow)
      }));

      const nonPrivateMembers = enrichedMembers.filter((m) => m.status.state !== 'private');
      const freeNowMembers = nonPrivateMembers.filter((m) => m.status.state === 'free');
      const privateMembers = enrichedMembers.filter((m) => m.status.state === 'private');

      const fullGroupOverlap = overlap(
        [state.user, ...nonPrivateMembers.map((m) => m.friend)],
        currentNow.dayIndex,
        { viewerId: state.user.id, groups: state.groups }
      );

      // Search upcoming days if no all-free window today
      const nextDayGroupOverlap = !fullGroupOverlap.bestWindow
        ? findNextDayWithOverlap(
            [state.user, ...nonPrivateMembers.map((m) => m.friend)],
            currentNow.dayIndex,
            { viewerId: state.user.id, groups: state.groups }
          )
        : null;

      const subsetOverlap = !fullGroupOverlap.bestWindow
        ? bestWindowForMostPeople(
            state.user,
            nonPrivateMembers.map((m) => m.friend),
            currentNow.dayIndex,
            state.groups,
            currentNow
          )
        : null;

      const bestWin = fullGroupOverlap.bestWindow || nextDayGroupOverlap?.bestWindow || subsetOverlap?.window || null;
      const bestWinDayLabel = fullGroupOverlap.bestWindow
        ? 'today'
        : nextDayGroupOverlap?.bestWindow
        ? nextDayGroupOverlap.dayShort
        : 'today';

      const overlapParticipants =
        fullGroupOverlap.bestWindow || nextDayGroupOverlap?.bestWindow
          ? [state.user, ...nonPrivateMembers.map((m) => m.friend)]
          : subsetOverlap?.participants || [state.user, ...nonPrivateMembers.map((m) => m.friend)];

      const totalCompared = nonPrivateMembers.length + 1;
      const eyebrowText = bestWin
        ? `NEXT TIME ALL ${totalCompared} ARE FREE · ${formatDuration(bestWin.duration).toUpperCase()}`
        : `NEXT TIME ALL ${totalCompared} ARE FREE`;

      const headlineText = bestWin
        ? `${bestWin.formatted} ${bestWinDayLabel}`
        : 'Compare schedules';

      return {
        group,
        members,
        enrichedMembers,
        nonPrivateMembers,
        freeNowMembers,
        privateMembers,
        fullGroupOverlap,
        subsetOverlap,
        bestWindow: bestWin,
        bestWinDayLabel,
        overlapParticipants,
        eyebrowText,
        headlineText
      };
    }
  });
}

/**
 * Memoized `freeTogether(you, friend)` selector for Screens 3 and 35 (Addendum C §2 & §4)
 */
export function selectFreeTogether(state, friendId = null, rawDayIndex = null, currentNow = now()) {
  const friend = selectFriendById(state, friendId || state.ui.activeFriendId) || state.friends?.[0] || null;
  if (!friend) return null;

  const dayIndex =
    typeof rawDayIndex === 'number'
      ? rawDayIndex
      : typeof state.ui.friendScheduleDayIndex === 'number'
      ? state.ui.friendScheduleDayIndex
      : currentNow.dayIndex;

  const signature = `${getOwnerRev(state, 'francis')}|${getOwnerRev(state, friend.id)}|${getPersonPrivacySig(
    state,
    friend.id
  )}|${dayIndex}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `freeTogether:${friend.id}:${dayIndex}`,
    owners: ['francis', friend.id],
    days: [dayIndex],
    signature,
    compute: () => {
      const weekDates = getWeekDates(currentNow);
      const dayMeta = weekDates[dayIndex] || weekDates[currentNow.dayIndex] || weekDates[0];
      const friendSt = selectPersonStatus(state, friend.id, currentNow);
      const isPrivate = friendSt.state === 'private';

      const sharedOverlap = !isPrivate
        ? overlap([state.user, friend], dayIndex, { viewerId: state.user.id, groups: state.groups })
        : null;

      const bestWindow = sharedOverlap?.bestWindow || null;
      const windows = sharedOverlap?.windows || [];

      const freeTogetherHeadline = bestWindow
        ? `Best window ${formatCompactRange(bestWindow.start, bestWindow.end)} (${formatDuration(bestWindow.duration)})`
        : `No shared free time on ${dayMeta.short}`;

      const freeTogetherSub =
        windows.length > 0
          ? `${dayMeta.short} shared: ${windows.map((w) => formatCompactRange(w.start, w.end)).join(' · ')}`
          : 'Tap Plan to check other days';

      const findTimeLabel = bestWindow
        ? `Find a time with ${friend.firstName} (${formatCompactRange(bestWindow.start, bestWindow.end)}) →`
        : `Find a time with ${friend.firstName} →`;

      const canvasStart = DAY_WINDOW_START;
      const canvasSpan = DAY_WINDOW_END - DAY_WINDOW_START;
      const dayEntries = isPrivate ? [] : getEntriesForDay(friend, dayIndex);
      const dayFreeIntervals = isPrivate
        ? []
        : computeFreeIntervals(friend, dayIndex, canvasStart, DAY_WINDOW_END);
      const nowPct = Math.max(0, Math.min(100, ((currentNow.minutes - canvasStart) / canvasSpan) * 100));

      const weekColumns = weekDates.map((d) => ({
        dayMeta: d,
        isToday: d.dayIndex === currentNow.dayIndex,
        entries: isPrivate ? [] : getEntriesForDay(friend, d.dayIndex),
        freeIntervals: isPrivate
          ? []
          : computeFreeIntervals(friend, d.dayIndex, canvasStart, DAY_WINDOW_END).filter(
              (iv) => iv.end - iv.start >= 90
            )
      }));

      return {
        friend,
        dayIndex,
        dayMeta,
        friendStatus: friendSt,
        isPrivate,
        sharedOverlap,
        bestWindow,
        windows,
        freeTogetherHeadline,
        freeTogetherSub,
        findTimeLabel,
        dayEntries,
        dayFreeIntervals,
        nowPct,
        weekColumns
      };
    }
  });
}

/**
 * Memoized `linkPreview` selector for Screen 38 & Screen 5 (Addendum C §2 & §4)
 */
export function selectLinkPreview(state, rawLinkId = null, rawDayIndex = null, currentNow = now()) {
  const linkId = rawLinkId || state.ui.activeShareLinkId || 'francis_8472';
  const link = (state.shareLinks || []).find((l) => l.id === linkId) || null;
  const dayIndex =
    typeof rawDayIndex === 'number'
      ? rawDayIndex
      : typeof state.ui.myScheduleDayIndex === 'number'
      ? state.ui.myScheduleDayIndex
      : currentNow.dayIndex;

  const linkSig = link
    ? `${link.id}:${link.audience}:${link.hoursStart}:${link.hoursEnd}:${link.revoked ? 1 : 0}:${link.expired ? 1 : 0}:${link.expiresAt}`
    : 'none';
  const signature = `${getOwnerRev(state, 'francis')}|${linkSig}|${dayIndex}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `linkPreview:${linkId}:${dayIndex}`,
    owners: ['francis'],
    days: [dayIndex],
    signature,
    compute: () => {
      const linkStatus = selectShareLinkStatus(link, currentNow);
      const yourDay = selectYourDay(state, currentNow, dayIndex);
      const userStatus = yourDay.userStatus;
      const showFull = link?.audience === 'full';
      const canvasStart = link?.audience === 'specific_hours' ? link.hoursStart || 9 * 60 : DAY_WINDOW_START;
      const canvasEnd = link?.audience === 'specific_hours' ? link.hoursEnd || 17 * 60 : DAY_WINDOW_END;
      const canvasSpan = Math.max(60, canvasEnd - canvasStart);

      const entries = getEntriesForDay(state.user, dayIndex);
      const freeIntervals = computeFreeIntervals(state.user, dayIndex, canvasStart, canvasEnd);

      const summaryText = `${yourDay.yourDaySubText} · ${yourDay.nextFreeLabel}`;

      return {
        linkId,
        link,
        linkStatus,
        dayIndex,
        userStatus,
        yourDay,
        showFull,
        canvasStart,
        canvasEnd,
        canvasSpan,
        entries,
        freeIntervals,
        summaryText
      };
    }
  });
}

/**
 * Memoized `selectMyScheduleView` selector for Screens 8 (My Week) & 37 (My Day) (Addendum C §2 & §4)
 */
export function selectMyScheduleView(state, rawDayIndex = null, currentNow = now()) {
  const dayIndex =
    typeof rawDayIndex === 'number'
      ? rawDayIndex
      : typeof state.ui.myScheduleDayIndex === 'number'
      ? state.ui.myScheduleDayIndex
      : currentNow.dayIndex;

  const signature = `${getOwnerRev(state, 'francis')}|${dayIndex}|${state.ui.highlightClassId || ''}|${currentNow.dayIndex}|${currentNow.minutes}`;

  return memoizeSelector({
    cacheKey: `myScheduleView:${dayIndex}`,
    owners: ['francis'],
    days: null,
    signature,
    compute: () => {
      const canvasStart = DAY_WINDOW_START;
      const canvasEnd = DAY_WINDOW_END;
      const canvasSpan = canvasEnd - canvasStart;
      const weekDates = getWeekDates(currentNow);
      const dayMeta = weekDates[dayIndex] || weekDates[currentNow.dayIndex] || weekDates[0];

      const weekColumns = weekDates.map((d) => ({
        dayMeta: d,
        isToday: d.dayIndex === currentNow.dayIndex,
        entries: getEntriesForDay(state.user, d.dayIndex),
        freeIntervals: computeFreeIntervals(state.user, d.dayIndex, canvasStart, canvasEnd).filter(
          (iv) => iv.end - iv.start >= 120
        )
      }));

      const dayEntries = getEntriesForDay(state.user, dayIndex);
      const dayFreeIntervals = computeFreeIntervals(state.user, dayIndex, canvasStart, canvasEnd);
      const nowPct = Math.max(0, Math.min(100, ((currentNow.minutes - canvasStart) / canvasSpan) * 100));

      return {
        dayIndex,
        dayMeta,
        weekColumns,
        dayEntries,
        dayFreeIntervals,
        nowPct
      };
    }
  });
}

export function selectShareLinkStatus(link, currentNow = now()) {
  if (!link) return 'not_found';
  if (link.revoked) return 'revoked';
  if (link.expired) return 'expired';
  if (typeof link.expiresAt === 'number' && currentNow.epochMs >= link.expiresAt) {
    return 'expired';
  }
  return 'active';
}

export function selectActiveShareLinks(state, currentNow = now()) {
  const links = Array.isArray(state.shareLinks)
    ? state.shareLinks
    : Object.values(state.shareLinks?.links || {});
  return links.filter((l) => selectShareLinkStatus(l, currentNow) === 'active');
}

export function selectExpiredShareLinks(state, currentNow = now()) {
  const links = Array.isArray(state.shareLinks)
    ? state.shareLinks
    : Object.values(state.shareLinks?.links || {});
  return links.filter((l) => selectShareLinkStatus(l, currentNow) === 'expired');
}

export function selectNotificationsView(state, currentNow = now()) {
  const sorted = [...(state.notifications || [])];
  const unreadCount = sorted.filter((n) => n.unread).length;
  const filtered = state.ui.inboxFilter === 'Unread' ? sorted.filter((n) => n.unread) : sorted;

  const enriched = filtered.map((n) => ({
    ...n,
    relativeTime: n.timeAgo || formatRelativeTime(n.timestamp, currentNow.epochMs)
  }));

  const todayItems = enriched.filter((n) => n.bucket === 'TODAY' || n.timeAgo !== 'Yesterday');
  const yesterdayItems = enriched.filter((n) => !todayItems.includes(n));

  return {
    all: sorted,
    filtered: enriched,
    todayItems,
    yesterdayItems,
    unreadCount
  };
}

export function selectFindFriendsResults(state, rawQuery = state.ui.findFriendsQuery) {
  const q = String(rawQuery ?? state.ui.findFriendsSearch ?? '').trim().toLowerCase();
  const blockedIds = new Set((state.blockedPeople || []).map((b) => b.id));
  const blockedUsernames = new Set((state.blockedPeople || []).map((b) => (b.username || '').toLowerCase()));

  const pool = [];
  const seenIds = new Set();

  for (const person of state.directoryPeople || []) {
    if (blockedIds.has(person.id) || blockedUsernames.has((person.username || '').toLowerCase())) continue;
    const isFriend = (state.friends || []).some((f) => f.id === person.id);
    const isOutgoing = (state.outgoingRequests || []).some((r) => r.id === person.id);
    const isIncoming = (state.incomingRequests || []).some((r) => r.id === person.id || r.personId === person.id);
    seenIds.add(person.id);
    pool.push({
      ...person,
      relationship: isFriend
        ? 'friends'
        : isOutgoing
        ? 'outgoing_pending'
        : isIncoming
        ? 'incoming_pending'
        : 'none'
    });
  }

  for (const req of state.incomingRequests || []) {
    const pid = req.personId || req.id;
    if (seenIds.has(pid) || blockedIds.has(pid)) continue;
    seenIds.add(pid);
    pool.push({
      ...req,
      id: pid,
      relationship: 'incoming_pending'
    });
  }

  for (const friend of state.friends || []) {
    if (seenIds.has(friend.id) || blockedIds.has(friend.id)) continue;
    seenIds.add(friend.id);
    pool.push({
      ...friend,
      relationship: 'friends'
    });
  }

  if (!q) return pool;
  return pool.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      p.username.toLowerCase().includes(q) ||
      (p.firstName || '').toLowerCase().includes(q)
  );
}

/* ==========================================================================
   REPOSITORY INTERFACE (repo.getState, repo.dispatch, repo.subscribe, single write actions)
   ========================================================================== */

const PRIVACY_LEVELS_SET = new Set(['none', 'busy_only', 'free_only', 'free_busy', 'full']);

function formatRelativeTimeAgo(epochMs) {
  const ts = Number(epochMs);
  if (!Number.isFinite(ts) || ts <= 0) return 'Just now';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function normalizeServerPerson(raw, isFriend = false) {
  const id = String(raw?.id || raw?.username || '').trim().toLowerCase();
  const username = String(raw?.username || id).trim().toLowerCase();
  const firstName = String(raw?.firstName || (raw?.name || username || 'User').split(/\s+/)[0]).trim();
  const lastName = String(raw?.lastName || '').trim();
  const fullName = String(raw?.name || (lastName ? `${firstName} ${lastName}` : firstName)).trim();
  const initials = String(
    raw?.initials || ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase()
  ).slice(0, 2);
  const base = {
    id,
    personId: id,
    username,
    firstName,
    lastName,
    name: fullName,
    shortName: fullName,
    shortInitial: (firstName[0] || 'U').toUpperCase(),
    initials,
    avatarClass: raw?.avatarClass || 'av-mint',
    mutualCount: Number.isFinite(Number(raw?.mutualCount)) ? Number(raw.mutualCount) : 0,
    timeAgo: raw?.timeAgo || formatRelativeTimeAgo(raw?.createdAt || raw?.updatedAt),
    timestamp: Number(raw?.createdAt || raw?.updatedAt) || Date.now()
  };
  if (!isFriend) return base;
  const entries = Array.isArray(raw?.entries) ? cloneState(raw.entries) : [];
  return {
    ...base,
    groupTag: raw?.groupTag || 'Friends',
    shareLevel: raw?.shareLevel || 'full',
    shareLevelToUser: raw?.shareLevelToUser || 'full',
    sharesWithViewer: raw?.sharesWithViewer || 'full',
    viewerRule: raw?.viewerRule || 'full',
    relationship: 'friends',
    updatedAgo: entries.length > 0 ? 'Synced' : 'No timetable yet',
    entries
  };
}

function applyRelationshipsToState(state, rel) {
  if (!rel || typeof rel !== 'object') return;
  if (Array.isArray(rel.friends)) {
    const existingById = new Map((state.friends || []).map((f) => [f.id, f]));
    state.friends = rel.friends.map((raw) => {
      const normalized = normalizeServerPerson(raw, true);
      const prev = existingById.get(normalized.id);
      if (prev && prev.groupTag && prev.groupTag !== 'Friends') {
        normalized.groupTag = prev.groupTag;
      }
      if (!state.ownerScheduleRev) state.ownerScheduleRev = {};
      state.ownerScheduleRev[normalized.id] = (state.ownerScheduleRev[normalized.id] || 0) + 1;
      return normalized;
    });
  }
  if (Array.isArray(rel.incomingRequests)) {
    state.incomingRequests = rel.incomingRequests.map((raw) => normalizeServerPerson(raw, false));
  }
  if (Array.isArray(rel.outgoingRequests)) {
    state.outgoingRequests = rel.outgoingRequests.map((raw) => normalizeServerPerson(raw, false));
  }
  if (Array.isArray(rel.notifications)) {
    state.notifications = rel.notifications.map((n) => ({
      id: n.id,
      userId: n.userId,
      actorId: n.actorId,
      personId: n.actorId,
      kind: n.kind,
      title: n.title,
      detail: n.detail || '',
      unread: Boolean(n.unread),
      timeAgo: formatRelativeTimeAgo(n.createdAt),
      createdAt: Number(n.createdAt) || Date.now()
    }));
  }
}

export const repo = {
  getState() {
    return _state;
  },

  getLastChangeEvent() {
    return _lastChangeEvent;
  },

  subscribe(listener) {
    _listeners.add(listener);
    return () => _listeners.delete(listener);
  },

  subscribeScheduleChanges(listener) {
    _scheduleChangeListeners.add(listener);
    return () => _scheduleChangeListeners.delete(listener);
  },

  setErrorToastHandler(fn) {
    _errorToastHandler = fn;
  },

  setForcePersistFailure(flag) {
    _forcePersistFailure = Boolean(flag);
    if (_state) {
      _state.forcePersistFailure = _forcePersistFailure;
    }
    return _forcePersistFailure;
  },

  getForcePersistFailure() {
    return Boolean(_forcePersistFailure || _state?.forcePersistFailure);
  },

  // Direct single write path methods (Addendum C §1)
  addEntry(payload) {
    return addEntry(payload);
  },
  updateEntry(payload) {
    return updateEntry(payload);
  },
  deleteEntry(payload) {
    return deleteEntry(payload);
  },
  importEntries(payload) {
    return importEntries(payload);
  },
  applySimulatedChange(payload) {
    return applySimulatedChange(payload);
  },

  async hydrateFromNativeStorage() {
    try {
      const raw = await storageBridge.get(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof window !== 'undefined' && !isInspectorMode() && parsed?.dataMode !== 'production') {
          return _state;
        }
        _state = ensureScheduleRevs(migrateState(parsed));
        _selectorCache.clear();
        notifyListeners();
      }
    } catch (_e) {
      // ignore
    }
    return _state;
  },

  undoLastAction() {
    const last = _undoStack.pop();
    if (!last) return { ok: false };

    const prevRev = _state.scheduleRev || 1;
    const prevOwnerRevs = { ...(_state.ownerScheduleRev || {}) };
    const preUndoSnapshot = cloneState(_state);

    _state = ensureScheduleRevs(cloneState(last.snapshot));
    if (
      preUndoSnapshot.session?.apiToken &&
      _state.session?.loggedIn &&
      _state.session.userId === preUndoSnapshot.session.userId &&
      !_state.session.apiToken
    ) {
      _state.session.apiToken = preUndoSnapshot.session.apiToken;
    }

    let changeEvent = null;
    if (last.scheduleMeta) {
      const ownerId = last.scheduleMeta.ownerId || 'francis';
      _state.scheduleRev = prevRev + 1;
      _state.ownerScheduleRev = {
        ...prevOwnerRevs,
        [ownerId]: (prevOwnerRevs[ownerId] || 1) + 1
      };
      evaluateProposalConflicts(_state, {
        changedOwnerId: ownerId,
        changedEntryIds: last.scheduleMeta.entryIds || []
      });
      changeEvent = {
        ownerId,
        entryIds: last.scheduleMeta.entryIds || [],
        rev: _state.scheduleRev,
        changedDays: last.scheduleMeta.changedDays || [0, 1, 2, 3, 4, 5, 6]
      };
    }

    const persistRes = persistStateBeforeEmit(_state);
    if (!persistRes.ok) {
      _state = preUndoSnapshot;
      _undoStack.push(last);
      const errorToast = persistRes.error || 'Could not save schedule changes. Rolled back.';
      if (_errorToastHandler) {
        try {
          _errorToastHandler(errorToast);
        } catch (_e) {}
      }
      return { ok: false, rolledBack: true, error: errorToast, toast: errorToast };
    }

    if (last.scheduleMeta?.syncToServer) {
      const targetUserId = last.scheduleMeta.actualUserId || _state.user?.id || 'francis';
      const target = getOwnerTarget(_state, targetUserId);
      if (target.person) {
        syncScheduleToServer(targetUserId, target.person.entries || []);
      }
    }

    if (changeEvent) {
      invalidateSelectorsForChange(changeEvent);
    } else {
      _selectorCache.clear();
    }

    notifyListeners(changeEvent);
    return { ok: true, actionName: last.actionName, changeEvent, rev: _state.scheduleRev };
  },

  dispatch(actionType, payload = {}) {
    const preDispatchSnapshot = cloneState(_state);
    const currentNow = now();
    let result = { ok: true };

    // Route all schedule writes through the SINGLE WRITE PATH (Addendum C §1)
    switch (actionType) {
      case 'addEntry':
      case 'ADD_ENTRY':
        return addEntry(payload);

      case 'updateEntry':
      case 'UPDATE_ENTRY':
        return updateEntry(payload);

      case 'deleteEntry':
      case 'DELETE_ENTRY':
      case 'DELETE_CLASS':
        return deleteEntry(payload);

      case 'importEntries':
      case 'IMPORT_ENTRIES':
      case 'SAVE_OCR_TIMETABLE':
        return importEntries(payload);

      case 'applySimulatedChange':
      case 'SIMULATE_SCHEDULE_CHANGE':
        return applySimulatedChange(payload);

      case 'SAVE_CLASS_FORM': {
        const form = { ..._state.ui.classForm, ...payload };
        const mode = _state.ui.classFormMode;
        if (mode === 'edit-import-row') {
          const existingDrafts = (_state.ocrDrafts || []).filter((d) => d.id !== _state.ui.editingClassId);
          const validation = validateClassEntry(
            {
              id: null,
              activity: form.activity,
              days: form.days,
              start: form.starts,
              end: form.ends,
              repeat: form.repeat
            },
            existingDrafts
          );
          if (!validation.valid) {
            return { ok: false, errors: validation.errors };
          }
          const rawInputTitle = String(form.activity || '').trim();
          const explicitRoom = extractCleanRoomLocation(form.room || '');
          const parsedTitle = parseScheduleTitle(
            explicitRoom && !rawInputTitle.includes('(') ? `${rawInputTitle} (${explicitRoom})` : rawInputTitle
          );
          const cleanDetail = explicitRoom || extractCleanRoomLocation(parsedTitle.detail || '');
          const draft = (_state.ocrDrafts || []).find((d) => d.id === _state.ui.editingClassId);
          if (draft) {
            draft.title = parsedTitle.title;
            draft.short = parsedTitle.short;
            draft.detail = cleanDetail;
            draft.code = parsedTitle.short;
            draft.room = cleanDetail;
            draft.days = [...(form.days || [4])];
            draft.start = validation.parsed.startMins;
            draft.end = validation.parsed.endMins;
            draft.repeat = form.repeat || 'weekly';
            draft.notes = String(form.notes || '').trim();
            draft.flag = null;
            draft.flagReason = null;
            draft.needsReview = false;
            draft.invalidRequired = false;
            draft.amPmAmbiguous = false;
            draft.isTba = false;
          }
          _state.ui.classFormDirty = false;
          persistStateBeforeEmit(_state);
          notifyListeners();
          return {
            ok: true,
            returnTo: '4',
            toast: `Confirmed ${parsedTitle.short}`
          };
        }

        if (mode === 'edit' && _state.ui.editingClassId) {
          return updateEntry({ ...form, id: _state.ui.editingClassId, ownerId: 'francis' });
        }
        return addEntry({ ...form, ownerId: 'francis' });
      }

      default:
        break;
    }

    switch (actionType) {
      case 'SET_UI': {
        _state.ui = { ..._state.ui, ...payload };
        if (payload?.themeMode) {
          const normalized = saveThemeMode(payload.themeMode);
          _state.ui.themeMode = normalized;
        }
        break;
      }

      case 'SET_THEME_MODE': {
        const normalized = saveThemeMode(payload?.themeMode);
        _state.ui = { ...(_state.ui || {}), themeMode: normalized };
        result = { ok: true, themeMode: normalized };
        break;
      }

      /* --------------------------------------------------------------------
         Data Modes & Dev Menu Actions (Addendum B §2 & §4)
         -------------------------------------------------------------------- */
      case 'RESET_SEED':
      case 'LOAD_SAMPLE_DATA': {
        _inMemoryCredentialVerifiers.clear();
        _state = applyPersistedTheme(ensureScheduleRevs(createSeedState()));
        _forcePersistFailure = false;
        _selectorCache.clear();
        persistStateBeforeEmit(_state);
        notifyListeners();
        return { ok: true, toast: 'Sample roster loaded (146 entries)' };
      }

      case 'RESET_TO_CLEAN': {
        _state = applyPersistedTheme(ensureScheduleRevs(createCleanState()));
        _selectorCache.clear();
        persistStateBeforeEmit(_state);
        notifyListeners();
        return { ok: true, toast: 'Reset to clean state' };
      }

      case 'TOGGLE_PERSIST_FAILURE': {
        const nextVal =
          typeof payload.force === 'boolean' ? payload.force : !this.getForcePersistFailure();
        this.setForcePersistFailure(nextVal);
        return {
          ok: true,
          forcePersistFailure: nextVal,
          toast: `Simulate storage failure: ${nextVal ? 'ON' : 'OFF'}`
        };
      }

      case 'TOGGLE_FRIEND_PRIVATE': {
        const friendId = payload.friendId || _state.ui.activeFriendId;
        const friend = (_state.friends || []).find((f) => f.id === friendId);
        if (!friend) return { ok: false, error: 'Friend not found' };
        const currentlyPrivate =
          friend.shareLevel === 'none' ||
          friend.sharesWithViewer === 'none' ||
          friend.shareLevelToUser === 'private' ||
          friend.shareLevelToUser === 'none';
        const nextLevel =
          typeof payload.isPrivate === 'boolean'
            ? payload.isPrivate
              ? 'none'
              : 'full'
            : currentlyPrivate
            ? 'full'
            : 'none';
        friend.shareLevel = nextLevel;
        friend.shareLevelToUser = nextLevel === 'none' ? 'private' : 'full';
        friend.sharesWithViewer = nextLevel;
        friend.isPrivate = nextLevel === 'none';
        if (nextLevel === 'full') {
          friend.accessRequested = false;
        }
        for (const n of _state.notifications || []) {
          if (n.personId === friend.id && (n.kind === 'schedule_update' || n.type === 'schedule_updated')) {
            n.canView = nextLevel !== 'none';
          }
        }
        invalidateSelectorsForChange({ ownerId: friend.id });
        result = {
          ok: true,
          isPrivate: nextLevel === 'none',
          toast: nextLevel === 'none' ? `${friend.firstName} is now private` : `${friend.firstName} shares full schedule`
        };
        break;
      }

      /* --------------------------------------------------------------------
         Auth & Session Lifecycle (P0 Fix #2: Real Auth & User Isolation)
         -------------------------------------------------------------------- */
      case 'AUTH_SUBMIT': {
        const mode = payload.mode || _state.ui.authMode || 'signin';
        const baseForm = { ..._state.ui.authForm };
        if (mode === 'create' && payload.email === undefined && baseForm.email === 'francis@cnu.edu.ph') {
          baseForm.email = '';
        }
        const form = { ...baseForm, ...payload };
        const validation = validateAuthForm(form, mode);
        if (!validation.valid) {
          return { ok: false, errors: validation.errors };
        }
        const cleanUsername = String(form.username || form.email?.split('@')[0] || '')
          .trim()
          .toLowerCase()
          .replace(/^@/, '');

        if (!_state.accounts) {
          _state.accounts = {};
        }

        // Save current user to accounts store before switching (non-secret profile metadata only)
        if (_state.user && _state.user.id) {
          _state.accounts[_state.user.id] = sanitizeAccountRecord({
            ..._state.user,
            entries: [...(_state.user.entries || [])]
          });
        }

        if (mode === 'create') {
          if (_state.accounts[cleanUsername]) {
            return { ok: false, errors: { username: 'Username already exists' } };
          }
          const firstName = String(form.firstName || form.name || cleanUsername).trim();
          const lastName = String(form.lastName || '').trim();
          const fullName = lastName ? `${firstName} ${lastName}` : firstName;
          const initials = ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();
          const explicitEmail = String(payload.email !== undefined ? payload.email : form.email || '')
            .trim()
            .toLowerCase();
          const email = explicitEmail || `${cleanUsername}@cnu.edu.ph`;

          _inMemoryCredentialVerifiers.set(cleanUsername, computeLocalVerifier(form.password));

          const newAccount = {
            id: cleanUsername,
            username: cleanUsername,
            email,
            authProvider: 'password',
            firstName,
            lastName,
            name: fullName,
            initials,
            shortInitial: firstName[0].toUpperCase(),
            avatarClass: 'av-ink',
            timezone: 'Asia/Manila',
            timeZone: 'Asia/Manila',
            entries: [],
            privacyConfig: cloneState(_state.privacy || {})
          };

          _state.accounts[cleanUsername] = sanitizeAccountRecord(newAccount);
          _state.user = cloneState(sanitizeAccountRecord(newAccount));
          _state.scheduleRev = (_state.scheduleRev || 1) + 1;
          _state.ownerScheduleRev[cleanUsername] = 1;
          invalidateSelectorsForChange({ ownerId: cleanUsername });
        resetSelfSelectors();

          _state.session = {
            loggedIn: true,
            userId: cleanUsername,
            onboarding: true,
            signedOutNotice: false,
            apiToken: null
          };

          // Register on backend server if available (P0 Fix #1)
          if (typeof fetch !== 'undefined') {
            Promise.resolve(
              fetch('/api/auth/register', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  username: cleanUsername,
                  email: newAccount.email,
                  password: form.password,
                  firstName,
                  lastName
                })
              })
            )
              .then((res) => (res?.ok && typeof res.json === 'function' ? res.json() : null))
              .then((data) => {
                if (data?.ok && data?.token) {
                  saveApiTokenForUser(cleanUsername, data.token);
                }
              })
              .catch(() => {});
          }

          result = { ok: true, mode: 'create', nextScreen: _state.dataMode === 'production' ? '1' : '28' };
        } else {
          // Sign In mode: verify credentials & isolate profile
          let account = _state.accounts[cleanUsername];
          // Check if user is among friends in seed
          if (!account) {
            const matchedFriend = (_state.friends || []).find(
              (f) => f.id === cleanUsername || f.username === cleanUsername
            );
            if (matchedFriend) {
              account = {
                id: matchedFriend.id,
                username: matchedFriend.username || matchedFriend.id,
                email: `${matchedFriend.id}@cnu.edu.ph`,
                authProvider: 'password',
                firstName: matchedFriend.firstName,
                lastName: matchedFriend.lastName || '',
                name: matchedFriend.name,
                initials: matchedFriend.initials || 'FR',
                shortInitial: matchedFriend.shortInitial || matchedFriend.name[0],
                avatarClass: matchedFriend.avatarClass || 'av-mint',
                timezone: 'Asia/Manila',
                timeZone: 'Asia/Manila',
                entries: [...(matchedFriend.entries || [])],
                privacyConfig: cloneState(_state.privacy || {})
              };
              _state.accounts[matchedFriend.id] = sanitizeAccountRecord(account);
              if (!_inMemoryCredentialVerifiers.has(matchedFriend.id)) {
                _inMemoryCredentialVerifiers.set(matchedFriend.id, DEFAULT_DEMO_VERIFIER);
              }
            }
          }

          if (!account) {
            return {
              ok: false,
              errors: { username: 'Account does not exist. Please check your username or sign up.' }
            };
          }

          // Verify password against non-persisted in-memory verifier
          if (account.authProvider === 'google' && !_inMemoryCredentialVerifiers.has(cleanUsername)) {
            return {
              ok: false,
              errors: { password: 'This account uses Continue with Google.' }
            };
          }
          const expectedVerifier = _inMemoryCredentialVerifiers.get(cleanUsername) || DEFAULT_DEMO_VERIFIER;
          if (computeLocalVerifier(form.password) !== expectedVerifier) {
            return {
              ok: false,
              errors: { password: 'Incorrect password' }
            };
          }

          // Isolated user profile switch - does not mutate Francis or other accounts!
          _state.user = cloneState(sanitizeAccountRecord(account));
          _state.scheduleRev = (_state.scheduleRev || 1) + 1;
          _state.ownerScheduleRev[account.id] = (_state.ownerScheduleRev[account.id] || 1) + 1;
          invalidateSelectorsForChange({ ownerId: account.id });
        resetSelfSelectors();

          const loginUserId = _state.user.id;
          const hasZeroClasses = (_state.user.entries || []).length === 0;
          _state.session = {
            loggedIn: true,
            userId: loginUserId,
            onboarding: hasZeroClasses,
            signedOutNotice: false,
            apiToken: null
          };

          // Login on backend if available (P0 Fix #1)
          if (typeof fetch !== 'undefined') {
            Promise.resolve(
              fetch('/api/auth/login', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  username: cleanUsername,
                  password: form.password
                })
              })
            )
              .then((res) => (res?.ok && typeof res.json === 'function' ? res.json() : null))
              .then((data) => {
                if (data?.ok && data?.token) {
                  saveApiTokenForUser(loginUserId, data.token);
                }
              })
              .catch(() => {});
          }

          result = {
            ok: true,
            mode: 'signin',
            nextScreen: _state.dataMode === 'production' ? '1' : hasZeroClasses ? '28' : '1'
          };
        }
        break;
      }

      case 'GOOGLE_AUTH_SUCCESS': {
        const incomingUser = payload?.user;
        if (!incomingUser || typeof incomingUser !== 'object') {
          return { ok: false, error: 'Invalid Google user payload' };
        }

        const userId = String(
          incomingUser.id || incomingUser.username || incomingUser.email?.split('@')[0] || ''
        )
          .trim()
          .toLowerCase()
          .replace(/^@/, '');
        if (!userId) {
          return { ok: false, error: 'Google user is missing an identifier' };
        }

        if (!_state.accounts) {
          _state.accounts = {};
        }

        // Preserve current user record before switching accounts (non-secret metadata only)
        if (_state.user && _state.user.id && _state.user.id !== userId) {
          _state.accounts[_state.user.id] = sanitizeAccountRecord({
            ..._state.user,
            entries: [...(_state.user.entries || [])]
          });
        }

        const existingTarget = _state.accounts[userId];
        const firstName = String(
          incomingUser.firstName ||
            incomingUser.name?.split(/\s+/)[0] ||
            existingTarget?.firstName ||
            userId
        ).trim();
        const lastName = String(
          incomingUser.lastName !== undefined
            ? incomingUser.lastName
            : existingTarget?.lastName || ''
        ).trim();
        const fullName = incomingUser.name || (lastName ? `${firstName} ${lastName}` : firstName);
        const initials =
          incomingUser.initials ||
          ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();
        const resolvedEntries = Array.isArray(payload.entries)
          ? cloneState(payload.entries)
          : Array.isArray(incomingUser.entries)
          ? cloneState(incomingUser.entries)
          : cloneState(existingTarget?.entries || []);

        const blankPrivacyConfig = {
          globalAudience: 'friends',
          personOverrides: {},
          groupRules: {},
          accessOverrides: []
        };
        const isProdMode = _state.dataMode === 'production';
        const isSwitchingUser = Boolean(_state.user?.id && _state.user.id !== userId);
        if (isProdMode && (payload.isNewUser || isSwitchingUser || !_state.session?.loggedIn)) {
          _state.friends = [];
          _state.groups = [];
          _state.incomingRequests = [];
          _state.outgoingRequests = [];
          _state.connectedRequestCards = [];
          _state.notifications = [];
          _state.blockedPeople = [];
          _state.directoryPeople = [];
          _state.directory = [];
          _state.accessOverrides = [];
          _state.privacy = cloneState(blankPrivacyConfig);
        }

        // Build isolated account without storing any password field
        const googleAccount = {
          id: userId,
          username: String(incomingUser.username || existingTarget?.username || userId)
            .trim()
            .toLowerCase(),
          email: String(incomingUser.email || existingTarget?.email || `${userId}@cnu.edu.ph`)
            .trim()
            .toLowerCase(),
          googleSub: incomingUser.googleSub || existingTarget?.googleSub || null,
          authProvider: 'google',
          firstName,
          lastName,
          name: fullName,
          initials,
          shortInitial: firstName[0].toUpperCase(),
          avatarClass: incomingUser.avatarClass || existingTarget?.avatarClass || 'av-mint',
          timezone: 'Asia/Manila',
          timeZone: 'Asia/Manila',
          entries: resolvedEntries,
          privacyConfig: cloneState(
            existingTarget?.privacyConfig || (isProdMode ? blankPrivacyConfig : _state.privacy || blankPrivacyConfig)
          )
        };

        _state.accounts[userId] = googleAccount;
        _state.user = cloneState(googleAccount);
        _state.scheduleRev = (_state.scheduleRev || 1) + 1;
        _state.ownerScheduleRev[userId] = (_state.ownerScheduleRev[userId] || 1) + 1;
        invalidateSelectorsForChange({ ownerId: userId });
        resetSelfSelectors();

        const hasZeroClasses = resolvedEntries.length === 0;
        const incomingToken =
          typeof payload.token === 'string' && payload.token.trim()
            ? payload.token.trim()
            : typeof payload.apiToken === 'string' && payload.apiToken.trim()
            ? payload.apiToken.trim()
            : null;
        _state.session = {
          loggedIn: true,
          userId: _state.user.id,
          onboarding: hasZeroClasses,
          signedOutNotice: false,
          apiToken: incomingToken
        };
        if (payload.relationships) {
          applyRelationshipsToState(_state, payload.relationships);
        }
        _state.ui.googleAuthError = null;
        _state.ui.googleAuthLoading = false;

        result = {
          ok: true,
          mode: 'google',
          isNewUser: Boolean(payload.isNewUser),
          nextScreen: _state.dataMode === 'production' ? '1' : hasZeroClasses ? '28' : '1'
        };
        break;
      }

      case 'HYDRATE_AUTH_SESSION': {
        const incomingUser = payload?.user;
        if (!incomingUser || typeof incomingUser !== 'object') {
          return { ok: false, error: 'Invalid session user payload' };
        }
        const userId = String(incomingUser.id || incomingUser.username || '')
          .trim()
          .toLowerCase()
          .replace(/^@/, '');
        if (!userId) {
          return { ok: false, error: 'Session user is missing an identifier' };
        }
        const firstName = String(
          incomingUser.firstName || incomingUser.name?.split(/\s+/)[0] || userId
        ).trim();
        const lastName = String(incomingUser.lastName || '').trim();
        const fullName = incomingUser.name || (lastName ? `${firstName} ${lastName}` : firstName);
        const initials =
          incomingUser.initials ||
          ((firstName[0] || 'U') + (lastName[0] || firstName[1] || '')).toUpperCase();
        const resolvedEntries = Array.isArray(payload.entries)
          ? cloneState(payload.entries)
          : Array.isArray(incomingUser.entries)
          ? cloneState(incomingUser.entries)
          : [];
        const blankPrivacyConfig = {
          globalAudience: 'friends',
          personOverrides: {},
          groupRules: {},
          accessOverrides: []
        };
        const isProdMode = _state.dataMode === 'production';
        const isSwitchingUser = Boolean(_state.user?.id && _state.user.id !== userId);
        if (isProdMode && (isSwitchingUser || !_state.session?.loggedIn)) {
          _state.friends = [];
          _state.groups = [];
          _state.incomingRequests = [];
          _state.outgoingRequests = [];
          _state.connectedRequestCards = [];
          _state.notifications = [];
          _state.blockedPeople = [];
          _state.directoryPeople = [];
          _state.directory = [];
          _state.accessOverrides = [];
          _state.privacy = cloneState(blankPrivacyConfig);
        }
        const existingTarget = _state.accounts?.[userId];
        const hydratedAccount = sanitizeAccountRecord({
          id: userId,
          username: String(incomingUser.username || userId).trim().toLowerCase(),
          email: String(incomingUser.email || existingTarget?.email || `${userId}@cnu.edu.ph`)
            .trim()
            .toLowerCase(),
          googleSub: incomingUser.googleSub || existingTarget?.googleSub || null,
          authProvider: incomingUser.authProvider || existingTarget?.authProvider || 'password',
          firstName,
          lastName,
          name: fullName,
          initials,
          shortInitial: firstName[0].toUpperCase(),
          avatarClass: incomingUser.avatarClass || existingTarget?.avatarClass || 'av-ink',
          timezone: 'Asia/Manila',
          timeZone: 'Asia/Manila',
          entries: resolvedEntries,
          privacyConfig: cloneState(
            existingTarget?.privacyConfig || (isProdMode ? blankPrivacyConfig : _state.privacy || blankPrivacyConfig)
          )
        });
        if (!_state.accounts) _state.accounts = {};
        _state.accounts[userId] = hydratedAccount;
        _state.user = cloneState(hydratedAccount);
        _state.scheduleRev = (_state.scheduleRev || 1) + 1;
        _state.ownerScheduleRev[userId] = (_state.ownerScheduleRev[userId] || 1) + 1;
        invalidateSelectorsForChange({ ownerId: userId });
        resetSelfSelectors();
        _state.session = {
          loggedIn: true,
          userId,
          onboarding: resolvedEntries.length === 0,
          signedOutNotice: false,
          apiToken:
            typeof payload.token === 'string' && payload.token.trim()
              ? payload.token.trim()
              : _state.session?.apiToken || null
        };
        if (payload.relationships) {
          applyRelationshipsToState(_state, payload.relationships);
        }
        result = { ok: true, nextScreen: '1' };
        break;
      }

      case 'SYNC_RELATIONSHIPS': {
        applyRelationshipsToState(_state, payload);
        _selectorCache.clear();
        result = { ok: true };
        break;
      }

      case 'RESET_TO_PRODUCTION_AUTH': {
        _state = ensureScheduleRevs(createProductionCleanState());
        _selectorCache.clear();
        result = { ok: true, nextScreen: '26' };
        break;
      }

      case 'SIGN_OUT': {
        const prevToken = _state.session?.apiToken || null;
        if (typeof fetch !== 'undefined' && (prevToken || _state.dataMode === 'production')) {
          try {
            Promise.resolve(
              fetch('/api/auth/logout', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getApiAuthHeaders({}, prevToken)
              })
            ).catch(() => {});
          } catch (_e) {}
        }
        if (_state.dataMode === 'production') {
          _state = applyPersistedTheme(ensureScheduleRevs(createProductionCleanState()));
          _selectorCache.clear();
        }
        _state.session = {
          loggedIn: false,
          userId: null,
          onboarding: false,
          signedOutNotice: true,
          apiToken: null
        };
        result = { ok: true, nextScreen: '26' };
        break;
      }

      case 'DELETE_ACCOUNT': {
        const userIdToDelete = _state.user?.id;
        const apiTokenToUse = _state.session?.apiToken || null;
        if (userIdToDelete) {
          _inMemoryCredentialVerifiers.delete(userIdToDelete);
        }
        if (userIdToDelete && _state.accounts) {
          delete _state.accounts[userIdToDelete];
        }

        // Call backend durable deletion transaction (P1 Fix #7)
        if (userIdToDelete && typeof fetch !== 'undefined') {
          fetch(`/api/users/${encodeURIComponent(userIdToDelete)}`, {
            method: 'DELETE',
            credentials: 'same-origin',
            headers: getApiAuthHeaders({}, apiTokenToUse)
          }).catch(() => {});
        }

        const wiped = applyPersistedTheme(
          ensureScheduleRevs(
            _state.dataMode === 'production' ? createProductionCleanState() : createCleanState()
          )
        );
        wiped.session = {
          loggedIn: false,
          userId: null,
          onboarding: false,
          signedOutNotice: false,
          apiToken: null
        };
        _state = wiped;
        _selectorCache.clear();

        // Clear all storage layers durably before emitting
        try {
          if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
          if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(STORAGE_KEY);
        } catch (_e) {}
        storageBridge.remove(STORAGE_KEY).catch(() => {});

        notifyListeners();
        return { ok: true, nextScreen: '26' };
      }

      /* --------------------------------------------------------------------
         Proposals / "Suggest" (V2 §4.3 & Addendum C §4)
         -------------------------------------------------------------------- */
      case 'CREATE_PROPOSAL': {
        const friendIds = (_state.friends || []).map((f) => f.id);
        const val = validateProposalInput(payload, friendIds);
        if (!val.valid) {
          return { ok: false, error: val.error };
        }

        pushUndoSnapshot('CREATE_PROPOSAL', _state);
        const { windowStart, windowEnd, participantIds, dayIndex } = payload;
        const propId = `prop_${Date.now()}`;
        const resolvedDay = typeof dayIndex === 'number' ? dayIndex : _state.ui.overlapDayIndex;
        const resolvedParticipants = participantIds || _state.ui.overlapParticipantIds || ['francis', 'gian', 'danica'];
        const proposal = {
          id: propId,
          dayIndex: resolvedDay,
          windowStart,
          windowEnd,
          start: windowStart,
          end: windowEnd,
          participantIds: resolvedParticipants,
          status: 'Suggested',
          conflict: false,
          conflictWith: null
        };
        _state.proposals.push(proposal);
        _state.activeProposalId = propId;
        _state.proposalsRev = (_state.proposalsRev || 1) + 1;
        const friendNames = (proposal.participantIds || [])
          .filter((id) => id !== 'francis' && id !== _state.user.id)
          .map((id) => {
            const f = selectFriendById(_state, id);
            return f ? f.firstName : id;
          });
        const namesText =
          friendNames.length === 0
            ? 'friends'
            : friendNames.length === 1
            ? friendNames[0]
            : `${friendNames.slice(0, -1).join(', ')} and ${friendNames[friendNames.length - 1]}`;
        result = {
          ok: true,
          proposal,
          toast: `Suggested ${formatTime12(windowStart)} to ${namesText}`,
          canUndo: true
        };
        break;
      }

      /* --------------------------------------------------------------------
         Overlap Participants, Window Selection & Access Request
         -------------------------------------------------------------------- */
      case 'SELECT_OVERLAP_WINDOW': {
        const { dayIndex, start, end } = payload;
        _state.ui.selectedOverlapWindow = {
          dayIndex: typeof dayIndex === 'number' ? dayIndex : _state.ui.overlapDayIndex,
          start: Number(start),
          end: Number(end)
        };
        break;
      }

      case 'TOGGLE_OVERLAP_PARTICIPANT': {
        const personId = payload.personId;
        if (!personId || personId === 'francis' || personId === _state.user.id) {
          return { ok: false, reason: 'Cannot remove yourself' };
        }
        const current = [...(_state.ui.overlapParticipantIds || ['francis', 'gian', 'danica'])];
        const idx = current.indexOf(personId);
        if (idx >= 0) {
          const friendCount = current.filter((id) => id !== 'francis' && id !== _state.user.id).length;
          if (friendCount <= 1) {
            return { ok: false, reason: 'Select at least 1 friend to compare' };
          }
          current.splice(idx, 1);
        } else {
          current.push(personId);
        }
        _state.ui.overlapParticipantIds = current;
        _state.ui.overlapSelectedIds = current;
        _state.ui.selectedOverlapWindow = null;
        _state.activeProposalId = null;
        break;
      }

      case 'SET_OVERLAP_PARTICIPANTS': {
        const rawIds = Array.isArray(payload.participantIds) ? payload.participantIds : ['francis', 'gian', 'danica'];
        const validFriendIds = new Set((_state.friends || []).map((f) => f.id));
        validFriendIds.add('francis');
        if (_state.user?.id) validFriendIds.add(_state.user.id);
        validFriendIds.add('self');

        // Sanitize and filter to valid IDs only (P1 Fix #9)
        const ids = rawIds.filter((id) => validFriendIds.has(id));
        const effectiveUser = _state.user?.id || 'francis';
        const withUser = ids.includes(effectiveUser) ? ids : [effectiveUser, ...ids];
        _state.ui.overlapParticipantIds = withUser;
        _state.ui.overlapSelectedIds = withUser;
        if (typeof payload.dayIndex === 'number' && payload.dayIndex >= 0 && payload.dayIndex <= 6) {
          _state.ui.overlapDayIndex = payload.dayIndex;
        }
        _state.ui.selectedOverlapWindow = payload.selectedWindow || null;
        _state.activeProposalId = null;
        break;
      }

      case 'REQUEST_SCHEDULE_ACCESS': {
        const friendId = payload.friendId || _state.ui.activeFriendId;
        const friend = (_state.friends || []).find((f) => f.id === friendId);
        if (friend) {
          friend.accessRequested = true;
          invalidateSelectorsForChange({ ownerId: friend.id });
          result = {
            ok: true,
            toast: `Request sent to ${friend.firstName}`
          };
        }
        break;
      }

      /* --------------------------------------------------------------------
         Friend & Request Lifecycle (Addendum B §2: empty timetable on accept)
         -------------------------------------------------------------------- */
      case 'SEND_FRIEND_REQUEST': {
        const personId = String(payload.personId || payload.targetUserId || '').trim();
        if (!personId) return { ok: false, error: 'Missing target user' };
        let person = (_state.directoryPeople || []).find((p) => p.id === personId || p.username === personId);
        if (!person && (payload.name || payload.username)) {
          const fullName = String(payload.name || payload.username).trim();
          const firstName = String(payload.firstName || fullName.split(' ')[0] || fullName).trim();
          const username = String(payload.username || personId).trim().toLowerCase();
          person = {
            id: personId,
            firstName,
            lastName: String(payload.lastName || '').trim(),
            name: fullName,
            username,
            initials: firstName.slice(0, 2).toUpperCase(),
            avatarClass: payload.avatarClass || 'av-mint',
            mutualCount: 0,
            mutualText: 'Via link'
          };
        }
        if (!person) return { ok: false, error: 'User not found' };
        person.relationship = 'outgoing_pending';
        person.status = 'pending';
        if (!_state.outgoingRequests.some((r) => r.id === person.id)) {
          _state.outgoingRequests.unshift({
            id: person.id,
            firstName: person.firstName,
            lastName: person.lastName || '',
            name: person.name,
            username: person.username,
            initials: person.initials,
            avatarClass: person.avatarClass,
            mutualCount: person.mutualCount || 0,
            mutualText: person.mutualText || 'No mutual friends',
            timestamp: currentNow.epochMs
          });
        }
        for (const l of _state.shareLinks || []) {
          if (l.owner?.id === person.id || l.ownerId === person.id) {
            l.relationshipStatus = 'pending_sent';
          }
        }
        result = {
          ok: true,
          toast: `Request sent to ${person.name}`
        };
        break;
      }

      case 'CANCEL_OUTGOING_REQUEST': {
        const personId = payload.personId;
        const req = _state.outgoingRequests.find((r) => r.id === personId);
        _state.outgoingRequests = _state.outgoingRequests.filter((r) => r.id !== personId);
        const dirPerson = (_state.directoryPeople || []).find((p) => p.id === personId);
        if (dirPerson) {
          dirPerson.relationship = 'none';
          dirPerson.status = 'none';
        }
        result = {
          ok: true,
          toast: req ? `Cancelled request to ${req.firstName || req.name}` : 'Request cancelled'
        };
        break;
      }

      case 'ACCEPT_FRIEND_REQUEST': {
        const personId = payload.personId;
        const req =
          _state.incomingRequests.find((r) => r.id === personId || r.personId === personId) ||
          _state.notifications.find((n) => n.personId === personId && n.kind === 'friend_request');

        const resolvedId = req?.personId || req?.id || personId;
        const firstName = req?.firstName || (req?.name || 'Friend').split(' ')[0];
        const fullName = req?.name || firstName;
        const username = req?.username || firstName.toLowerCase();
        const initials = req?.initials || firstName.slice(0, 2).toUpperCase();
        const avatarClass = req?.avatarClass || 'av-peach';

        _state.incomingRequests = _state.incomingRequests.filter(
          (r) => r.id !== resolvedId && r.personId !== resolvedId && r.id !== personId
        );

        if (!_state.friends.some((f) => f.id === resolvedId)) {
          _state.friends.push({
            id: resolvedId,
            firstName,
            lastName: req?.lastName || '',
            name: fullName,
            shortName: fullName,
            shortInitial: initials[0],
            username,
            initials,
            avatarClass,
            mutualCount: req?.mutualCount || 3,
            groupTag: 'Friends',
            shareLevel: 'full',
            shareLevelToUser: 'full',
            sharesWithViewer: 'full',
            viewerRule: 'full',
            relationship: 'friends',
            updatedAgo: 'No timetable yet',
            entries: Array.isArray(req?.entries) ? [...req.entries] : []
          });
          _state.ownerScheduleRev[resolvedId] = 1;
        }

        if (!_state.connectedRequestCards.some((c) => c.personId === resolvedId)) {
          _state.connectedRequestCards.unshift({
            id: `${resolvedId}_connected`,
            personId: resolvedId,
            firstName,
            name: fullName,
            username,
            initials,
            avatarClass
          });
        }

        const existingNotif = _state.notifications.find(
          (n) => n.personId === resolvedId && n.kind === 'friend_request'
        );
        if (existingNotif) {
          existingNotif.kind = 'request_accepted';
          existingNotif.type = 'request_accepted';
          existingNotif.title = `You and ${firstName} are now friends`;
          existingNotif.detail = 'Now in your Friends';
          existingNotif.unread = false;
          existingNotif.canView = true;
        } else {
          _state.notifications.unshift({
            id: `notif_acc_${resolvedId}_${Date.now()}`,
            kind: 'request_accepted',
            type: 'request_accepted',
            personId: resolvedId,
            name: fullName,
            firstName,
            username,
            initials,
            avatarClass,
            title: `You and ${firstName} are now friends`,
            detail: 'Now in your Friends',
            timeAgo: 'Just now',
            timestamp: currentNow.epochMs,
            unread: false,
            bucket: 'TODAY',
            canView: true
          });
        }

        invalidateSelectorsForChange({ ownerId: resolvedId });
        result = {
          ok: true,
          toast: `You and ${firstName} are now friends`
        };
        break;
      }

      case 'DECLINE_FRIEND_REQUEST': {
        pushUndoSnapshot('DECLINE_FRIEND_REQUEST', _state);
        const personId = payload.personId;
        const req =
          _state.incomingRequests.find((r) => r.id === personId || r.personId === personId) ||
          _state.notifications.find((n) => n.personId === personId);
        const resolvedId = req?.personId || req?.id || personId;
        const name = req?.firstName || req?.name || 'Request';

        _state.incomingRequests = _state.incomingRequests.filter(
          (r) => r.id !== resolvedId && r.personId !== resolvedId && r.id !== personId
        );
        _state.notifications = _state.notifications.filter(
          (n) => !(n.personId === resolvedId && n.kind === 'friend_request')
        );

        result = {
          ok: true,
          toast: `Declined request from ${name}`,
          canUndo: true
        };
        break;
      }

      case 'REMOVE_FRIEND': {
        pushUndoSnapshot('REMOVE_FRIEND', _state);
        const friendId = payload.friendId || _state.ui.targetFriendIdForDialog;
        const friend = _state.friends.find((f) => f.id === friendId);
        const name = friend?.firstName || friend?.name || 'Friend';

        _state.friends = _state.friends.filter((f) => f.id !== friendId);
        for (const group of _state.groups) {
          group.memberIds = group.memberIds.filter((id) => id !== friendId);
        }
        _state.ui.overlapParticipantIds = (_state.ui.overlapParticipantIds || []).filter((id) => id !== friendId);
        if (_state.ui.overlapParticipantIds.length < 2 && _state.friends.length > 0) {
          _state.ui.overlapParticipantIds.push(_state.friends[0].id);
        }

        invalidateSelectorsForChange({ ownerId: friendId });
        result = {
          ok: true,
          toast: `Removed ${name}`,
          canUndo: true
        };
        break;
      }

      case 'BLOCK_USER': {
        pushUndoSnapshot('BLOCK_USER', _state);
        const target = payload.user || _state.ui.targetUserForBlock || {};
        const personId = payload.personId || target.id || 'marco';

        const existingFriend = _state.friends.find((f) => f.id === personId);
        const existingIn = _state.incomingRequests.find((r) => r.id === personId || r.personId === personId);
        const existingOut = _state.outgoingRequests.find((r) => r.id === personId);
        const existingDir = (_state.directoryPeople || []).find((d) => d.id === personId);

        const blockedEntry = {
          id: personId,
          firstName:
            existingFriend?.firstName ||
            existingIn?.firstName ||
            existingOut?.firstName ||
            existingDir?.firstName ||
            (target.name || 'Marco').split(' ')[0],
          name:
            existingFriend?.name ||
            existingIn?.name ||
            existingOut?.name ||
            existingDir?.name ||
            target.name ||
            'Marco',
          username:
            existingFriend?.username ||
            existingIn?.username ||
            existingOut?.username ||
            existingDir?.username ||
            target.username ||
            'marco',
          initials:
            existingFriend?.initials ||
            existingIn?.initials ||
            existingOut?.initials ||
            existingDir?.initials ||
            target.initials ||
            'MA',
          avatarClass:
            existingFriend?.avatarClass ||
            existingIn?.avatarClass ||
            existingOut?.avatarClass ||
            existingDir?.avatarClass ||
            target.avatarClass ||
            'av-lavender',
          previousRelationship: existingFriend ? 'friends' : existingIn ? 'incoming_pending' : 'none',
          previousFriendData: existingFriend ? cloneState(existingFriend) : null
        };

        _state.friends = _state.friends.filter((f) => f.id !== personId);
        _state.incomingRequests = _state.incomingRequests.filter(
          (r) => r.id !== personId && r.personId !== personId
        );
        _state.outgoingRequests = _state.outgoingRequests.filter((r) => r.id !== personId);
        _state.connectedRequestCards = _state.connectedRequestCards.filter((c) => c.personId !== personId);
        _state.notifications = _state.notifications.filter((n) => n.personId !== personId);
        for (const group of _state.groups) {
          group.memberIds = group.memberIds.filter((id) => id !== personId);
        }
        if (!_state.blockedPeople.some((b) => b.id === personId)) {
          _state.blockedPeople.push(blockedEntry);
        }

        invalidateSelectorsForChange({ ownerId: personId });
        result = {
          ok: true,
          toast: `Blocked @${blockedEntry.username}`,
          canUndo: true
        };
        break;
      }

      case 'UNBLOCK_USER': {
        const personId = payload.personId;
        const blocked = _state.blockedPeople.find((b) => b.id === personId);
        _state.blockedPeople = _state.blockedPeople.filter((b) => b.id !== personId);
        if (blocked && !_state.directoryPeople.some((d) => d.id === blocked.id)) {
          _state.directoryPeople.push({
            id: blocked.id,
            firstName: blocked.firstName,
            lastName: '',
            name: blocked.name,
            username: blocked.username,
            initials: blocked.initials,
            avatarClass: blocked.avatarClass,
            mutualCount: 0,
            mutualText: 'No mutual friends',
            relationship: 'none',
            entries: []
          });
        }
        result = {
          ok: true,
          toast: blocked ? `Unblocked @${blocked.username}` : 'User unblocked'
        };
        break;
      }

      /* --------------------------------------------------------------------
         Groups CRUD
         -------------------------------------------------------------------- */
      case 'CREATE_OR_UPDATE_GROUP': {
        const mode = payload.mode || _state.ui.groupFormMode || 'create';
        const selectedIds = Object.entries(_state.ui.groupFormMembers || {})
          .filter(([, checked]) => Boolean(checked))
          .map(([id]) => id);

        if (mode === 'add-members') {
          const group = _state.groups.find((g) => g.id === _state.ui.activeGroupId);
          if (!group) return { ok: false };
          group.memberIds = Array.from(new Set([...group.memberIds, ...selectedIds]));
          _state.ui.groupFormDirty = false;
          result = {
            ok: true,
            mode: 'add-members',
            groupId: group.id,
            toast: `Updated ${group.name}`
          };
        } else {
          const name = payload.name !== undefined ? payload.name : _state.ui.groupFormName;
          const validation = validateGroupName(name, _state.groups, null);
          if (!validation.valid) {
            return { ok: false, error: validation.error };
          }
          const cleanName = validation.cleanName;
          const id = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + Date.now().toString().slice(-3);
          const words = cleanName.split(/\s+/);
          const initials =
            words.length > 1
              ? (words[0][0] + words[1][0]).toUpperCase()
              : cleanName.slice(0, 2).toUpperCase();

          const newGroup = {
            id,
            name: cleanName,
            initials,
            avatarClass: 'av-mint',
            colorClass: 'av-mint',
            memberIds: selectedIds,
            notificationsEnabled: true
          };
          _state.groups.push(newGroup);
          _state.ui.activeGroupId = id;
          _state.ui.selectedGroupId = id;
          _state.ui.groupFormDirty = false;
          result = {
            ok: true,
            mode: 'create',
            groupId: id,
            toast: `Created ${cleanName}`
          };
        }
        break;
      }

      case 'RENAME_GROUP': {
        const groupId = payload.groupId || _state.ui.activeGroupId;
        const newName = payload.name !== undefined ? payload.name : _state.ui.renameGroupFormName;
        const validation = validateGroupName(newName, _state.groups, groupId);
        if (!validation.valid) {
          return { ok: false, error: validation.error };
        }
        const group = _state.groups.find((g) => g.id === groupId);
        if (!group) return { ok: false, error: 'Group not found' };
        group.name = validation.cleanName;
        const words = validation.cleanName.split(/\s+/);
        group.initials =
          words.length > 1
            ? (words[0][0] + words[1][0]).toUpperCase()
            : validation.cleanName.slice(0, 2).toUpperCase();
        result = {
          ok: true,
          toast: `Renamed to ${group.name}`
        };
        break;
      }

      case 'DELETE_GROUP': {
        const groupId = payload.groupId || _state.ui.activeGroupId;
        const group = _state.groups.find((g) => g.id === groupId);
        _state.groups = _state.groups.filter((g) => g.id !== groupId);
        if (_state.ui.activeGroupId === groupId) {
          _state.ui.activeGroupId = _state.groups[0]?.id || null;
        }
        if (_state.ui.nowGroupFilter && group && _state.ui.nowGroupFilter.toLowerCase() === group.name.toLowerCase()) {
          _state.ui.nowGroupFilter = 'All';
        }
        result = {
          ok: true,
          toast: group ? `Deleted ${group.name}` : 'Group deleted'
        };
        break;
      }

      case 'REMOVE_MEMBER_FROM_GROUP': {
        pushUndoSnapshot('REMOVE_MEMBER_FROM_GROUP', _state);
        const groupId = payload.groupId || _state.ui.activeGroupId;
        const memberId = payload.memberId;
        const group = _state.groups.find((g) => g.id === groupId);
        const friend = _state.friends.find((f) => f.id === memberId);
        if (group) {
          group.memberIds = group.memberIds.filter((id) => id !== memberId);
        }
        result = {
          ok: true,
          toast: `Removed ${friend?.firstName || 'member'} from ${group?.name || 'group'}`,
          canUndo: true
        };
        break;
      }

      case 'ADD_FRIEND_TO_GROUP': {
        const { friendId, groupId } = payload;
        const group = _state.groups.find((g) => g.id === groupId);
        const friend = _state.friends.find((f) => f.id === friendId);
        if (group && friend && !group.memberIds.includes(friendId)) {
          group.memberIds.push(friendId);
        }
        result = {
          ok: true,
          toast: `Added ${friend?.firstName || 'friend'} to ${group?.name || 'group'}`
        };
        break;
      }

      /* --------------------------------------------------------------------
         Classes Form UI Setup & OCR Draft Reset
         -------------------------------------------------------------------- */
      case 'OPEN_CLASS_FORM': {
        const mode = payload.mode || 'add';
        const returnTo = payload.returnTo || '8';
        _state.ui.classFormMode = mode;
        _state.ui.classFormReturnTo = returnTo;
        _state.ui.classFormDirty = false;

        if (mode === 'edit' && payload.classId) {
          const entry = _state.user.entries.find((e) => e.id === payload.classId);
          if (entry) {
            _state.ui.editingClassId = entry.id;
            const daysList = Array.isArray(entry.days)
              ? [...entry.days]
              : typeof entry.day === 'number'
              ? [entry.day]
              : [1];
            _state.ui.classForm = {
              activity: entry.short || entry.title || entry.code,
              room: extractCleanRoomLocation(entry.detail || '', entry.room || ''),
              days: daysList,
              starts: minutesToTimeInput(entry.start),
              ends: minutesToTimeInput(entry.end),
              repeat: entry.repeat || 'weekly',
              notes: entry.notes || ''
            };
          }
        } else if (mode === 'edit-import-row' && payload.draftId) {
          const draft = (_state.ocrDrafts || []).find((d) => d.id === payload.draftId);
          if (draft) {
            _state.ui.editingClassId = draft.id;
            _state.ui.classForm = {
              activity: draft.short || draft.title || draft.code,
              room: extractCleanRoomLocation(draft.detail || '', draft.room || ''),
              days: [...(draft.days || [4])],
              starts: minutesToTimeInput(draft.start),
              ends: minutesToTimeInput(draft.end),
              repeat: draft.repeat || 'weekly',
              notes: draft.notes || ''
            };
          }
        } else {
          _state.ui.editingClassId = null;
          const startMins = typeof payload.start === 'number' ? payload.start : 15 * 60;
          const endMins = typeof payload.end === 'number' ? payload.end : startMins + 90;
          const days = Array.isArray(payload.days)
            ? payload.days
            : [typeof payload.dayIndex === 'number' ? payload.dayIndex : 0];
          _state.ui.classForm = {
            activity:
              payload.activity !== undefined
                ? payload.activity
                : _state.dataMode === 'production'
                ? ''
                : 'ITEC309 (ZT32Am)',
            room:
              payload.room !== undefined
                ? payload.room
                : _state.dataMode === 'production'
                ? ''
                : 'ZT32Am',
            days,
            starts: minutesToTimeInput(startMins),
            ends: minutesToTimeInput(endMins),
            repeat: 'weekly',
            notes: ''
          };
        }
        break;
      }

      case 'RESET_OCR_DRAFTS': {
        _state.ocrDrafts = _state.dataMode === 'production' ? [] : createDefaultOcrDrafts();
        _state.ui.ocrError = null;
        _state.ui.ocrTruncated = false;
        _state.ui.ocrWarning = null;
        break;
      }

      case 'SET_OCR_DRAFTS': {
        _state.ocrDrafts = Array.isArray(payload.drafts) ? cloneState(payload.drafts) : [];
        _state.ui.ocrError = null;
        _state.ui.ocrTruncated = Boolean(payload.truncated);
        _state.ui.ocrWarning = payload.warning ? String(payload.warning) : null;
        break;
      }

      case 'DELETE_OCR_DRAFT': {
        const targetId = payload?.draftId || _state.ui.editingClassId;
        const beforeCount = (_state.ocrDrafts || []).length;
        const removed = (_state.ocrDrafts || []).find((d) => d.id === targetId) || null;
        _state.ocrDrafts = (_state.ocrDrafts || []).filter((d) => d.id !== targetId);
        if (_state.ui.editingClassId === targetId) {
          _state.ui.editingClassId = null;
          _state.ui.classFormDirty = false;
        }
        const removedLabel = removed ? removed.short || removed.title || 'row' : 'row';
        result = {
          ok: _state.ocrDrafts.length < beforeCount,
          removedId: targetId || null,
          remainingCount: _state.ocrDrafts.length,
          returnTo: '4',
          toast: _state.ocrDrafts.length < beforeCount ? `Removed ${removedLabel}` : null
        };
        break;
      }

      /* --------------------------------------------------------------------
         Notifications & Inbox
         -------------------------------------------------------------------- */
      case 'MARK_ALL_NOTIFICATIONS_READ': {
        for (const n of _state.notifications) {
          n.unread = false;
        }
        for (const r of _state.incomingRequests) {
          r.unread = false;
        }
        result = { ok: true, toast: 'All notifications marked read' };
        break;
      }

      case 'MARK_NOTIFICATION_READ': {
        const notif = _state.notifications.find((n) => n.id === payload.notificationId);
        if (notif) notif.unread = false;
        break;
      }

      case 'TOGGLE_NOTIFICATION_SETTING': {
        const { key, groupId } = payload;
        if (groupId) {
          const g = _state.groups.find((gr) => gr.id === groupId);
          if (g) {
            g.notificationsEnabled = !g.notificationsEnabled;
            result = { ok: true, toast: `${g.name} alerts ${g.notificationsEnabled ? 'on' : 'off'}` };
          }
        } else if (key && key in _state.notificationSettings) {
          _state.notificationSettings[key] = !_state.notificationSettings[key];
          result = { ok: true, toast: 'Notification preference saved' };
        }
        break;
      }

      /* --------------------------------------------------------------------
         Privacy & Share Links
         -------------------------------------------------------------------- */
      case 'SET_GLOBAL_AUDIENCE': {
        const audience = payload.audience;
        _state.user.privacyConfig.globalAudience = audience;
        _state.privacyRev = (_state.privacyRev || 1) + 1;
        const labels = {
          only_me: 'Only me',
          friends: 'Friends (free or busy)',
          selected: 'Selected friends'
        };
        result = {
          ok: true,
          toast: `Visibility saved: ${labels[audience] || audience}`
        };
        break;
      }

      case 'SET_ACCESS_RULE': {
        const validPersonIds = (_state.friends || []).map((f) => f.id);
        const validGroupIds = (_state.groups || []).map((g) => g.id);
        const val = validateAccessRuleInput(payload, validPersonIds, validGroupIds);
        if (!val.valid) {
          return { ok: false, error: val.error };
        }
        const { targetType, targetId, level } = payload;
        const normalized = PRIVACY_LEVELS_SET.has(level) ? level : labelToPrivacyLevel(level);
        if (targetType === 'group') {
          _state.user.privacyConfig.groupRules[targetId] = normalized;
        } else {
          _state.user.privacyConfig.personOverrides[targetId] = normalized;
        }
        _state.privacyRev = (_state.privacyRev || 1) + 1;
        result = {
          ok: true,
          toast: `Access updated to ${privacyLevelToLabel(normalized)}`
        };
        break;
      }

      case 'CREATE_SHARE_LINK': {
        const cfg = { ..._state.ui.shareSheetConfig, ...payload };
        const validation = validateShareLinkConfig(cfg);
        if (!validation.valid) {
          return { ok: false, error: validation.error };
        }
        const expiryDays = Number(cfg.expiryDays) || 6;
        const token = generateSecureToken();
        const id = token;
        const expiresAt = currentNow.epochMs + expiryDays * 86400000;
        const expiresLabel = `${expiryDays} ${expiryDays === 1 ? 'day' : 'days'} left`;
        const origin =
          typeof window !== 'undefined' &&
          window.location?.origin &&
          /^https?:\/\//i.test(window.location.origin)
            ? window.location.origin
            : 'https://cnu-free.vercel.app';
        const fullUrl = `${origin}/shared/${token}`;
        const visibility = (cfg.audience || 'free_busy') === 'full' ? 'full' : 'busy_free';

        const newLink = {
          id,
          token,
          ownerId: _state.user.id,
          url: fullUrl,
          audience: cfg.audience || 'free_busy',
          visibility,
          mode: cfg.audience || 'free_busy',
          hoursStart: typeof validation.hoursStart === 'number' ? validation.hoursStart : 540,
          hoursEnd: typeof validation.hoursEnd === 'number' ? validation.hoursEnd : 1020,
          createdAt: currentNow.epochMs,
          expiresAt,
          expiryDays,
          expiresLabel,
          revoked: false
        };
        _state.shareLinks.unshift(newLink);
        _state.ui.activeShareLinkId = id;

        // Sync with backend server (P0 Fix #1 & #4)
        if (typeof fetch !== 'undefined') {
          fetch('/api/share-links', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getApiAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              token,
              ownerId: _state.user.id,
              audience: newLink.audience,
              hoursStart: newLink.hoursStart,
              hoursEnd: newLink.hoursEnd,
              expiryDays
            })
          }).catch(() => {});
        }

        result = {
          ok: true,
          link: newLink,
          url: fullUrl,
          toast: 'Share link created & copied'
        };
        break;
      }

      case 'REVOKE_SHARE_LINK': {
        const linkId = payload.linkId || _state.ui.activeShareLinkId;
        const link = _state.shareLinks.find((l) => l.id === linkId || l.token === linkId);
        if (link) {
          link.revoked = true;
          if (typeof fetch !== 'undefined') {
            fetch(`/api/share-links/${encodeURIComponent(link.token || link.id)}`, {
              method: 'DELETE',
              credentials: 'same-origin',
              headers: getApiAuthHeaders()
            }).catch(() => {});
          }
        }
        result = {
          ok: true,
          toast: 'Share link revoked'
        };
        break;
      }

      case 'LOAD_EXTERNAL_SHARE_LINK': {
        const { link, owner, entries, relationshipStatus, isInviteProfile } = payload || {};
        if (link) {
          const id = link.token || link.id;
          const enriched = {
            ...link,
            id,
            relationshipStatus: relationshipStatus || link.relationshipStatus || 'none',
            isInviteProfile: Boolean(isInviteProfile || link.isInviteProfile),
            owner: owner || {
              id: link.ownerId || 'unknown',
              name: 'Friend',
              firstName: 'Friend',
              username: 'friend',
              avatarClass: 'av-ink'
            },
            entries: entries || []
          };
          const existingIdx = (_state.shareLinks || []).findIndex((l) => l.id === id || l.token === id);
          if (existingIdx >= 0) {
            _state.shareLinks[existingIdx] = enriched;
          } else {
            _state.shareLinks.unshift(enriched);
          }
          _state.ui.activeShareLinkId = id;
        }
        result = { ok: true };
        break;
      }

      case 'DELETE_EXPIRED_SHARE_LINK': {
        const linkId = payload.linkId;
        _state.shareLinks = _state.shareLinks.filter((l) => l.id !== linkId);
        result = {
          ok: true,
          toast: 'Expired link deleted'
        };
        break;
      }

      /* --------------------------------------------------------------------
         Profile & Avatar Color Editing
         -------------------------------------------------------------------- */
      case 'SAVE_PROFILE': {
        const form = { ..._state.ui.editProfileForm, ...payload };
        const check = validateProfileForm(form, _state.user, {
          ignoreStaticTaken: _state.dataMode === 'production'
        });
        if (!check.valid) {
          return { ok: false, errors: check.errors };
        }
        const firstName = String(form.firstName || '').trim();
        const lastName = String(form.lastName || '').trim();
        const username = check.usernameCheck.normalized;
        const fullName = lastName ? `${firstName} ${lastName}` : firstName;
        const initials = ((firstName[0] || 'F') + (lastName[0] || firstName[1] || 'R')).toUpperCase();

        _state.user.firstName = firstName;
        _state.user.lastName = lastName;
        _state.user.name = fullName;
        _state.user.username = username;
        _state.user.initials = initials;
        _state.user.shortInitial = firstName[0].toUpperCase();
        if (form.avatarClass) {
          _state.user.avatarClass = form.avatarClass;
        }
        _state.ui.editProfileForm = {
          firstName,
          lastName,
          username
        };
        result = {
          ok: true,
          toast: 'Profile saved'
        };
        break;
      }

      case 'CYCLE_AVATAR_COLOR': {
        const palette = ['av-ink', 'av-peach', 'av-mint', 'av-gold', 'av-lavender'];
        const nextClass =
          payload.avatarClass || palette[(palette.indexOf(_state.user.avatarClass) + 1) % palette.length];
        _state.user.avatarClass = nextClass;
        result = { ok: true, avatarClass: nextClass };
        break;
      }

      default:
        break;
    }

    const persistRes = persistStateBeforeEmit(_state);
    if (!persistRes.ok) {
      _state = preDispatchSnapshot;
      const errorMsg = persistRes.error || 'Failed to persist state changes. Rolled back.';
      if (_errorToastHandler) {
        try {
          _errorToastHandler(errorMsg);
        } catch (_e) {}
      }
      return { ok: false, rolledBack: true, error: errorMsg, toast: errorMsg };
    }

    notifyListeners();
    return result;
  },

  isFriendActionInFlight(personId) {
    const key = String(personId || '').trim().toLowerCase();
    return Boolean(key && _inFlightFriendActions.has(key));
  },

  async optimisticFriendAction({
    action,
    personId,
    name = '',
    username = '',
    apiCall = null,
    syncToServer = undefined
  } = {}) {
    const targetKey = String(personId || username || '').trim().toLowerCase();
    if (!targetKey) {
      return { ok: false, error: 'Missing target user' };
    }
    if (_inFlightFriendActions.has(targetKey)) {
      return { ok: false, duplicate: true, error: 'Request already in progress' };
    }

    const actionMap = {
      send: 'SEND_FRIEND_REQUEST',
      accept: 'ACCEPT_FRIEND_REQUEST',
      decline: 'DECLINE_FRIEND_REQUEST'
    };
    const dispatchType = actionMap[action];
    if (!dispatchType) {
      return { ok: false, error: 'Unsupported friend action' };
    }

    const snapshot = cloneState(_state);
    _inFlightFriendActions.add(targetKey);
    try {
      const localRes = this.dispatch(dispatchType, {
        personId: personId || targetKey,
        name,
        username
      });
      if (!localRes?.ok) {
        return localRes || { ok: false, error: 'Could not update friend request' };
      }

      const shouldSync =
        typeof apiCall === 'function' ||
        (syncToServer !== false &&
          _state.dataMode === 'production' &&
          typeof fetch !== 'undefined' &&
          Boolean(_state.session?.loggedIn));

      if (!shouldSync) {
        return localRes;
      }

      let apiRes;
      if (typeof apiCall === 'function') {
        apiRes = await apiCall();
      } else {
        const endpoint =
          action === 'send'
            ? '/api/friends/requests'
            : action === 'accept'
            ? `/api/friends/requests/${encodeURIComponent(personId || targetKey)}/accept`
            : `/api/friends/requests/${encodeURIComponent(personId || targetKey)}/decline`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: getApiAuthHeaders({ 'Content-Type': 'application/json' }),
          body: action === 'send' ? JSON.stringify({ targetUserId: personId || targetKey, username }) : '{}'
        });
        let data = null;
        try {
          data = await resp.json();
        } catch (_e) {}
        apiRes = {
          ok: Boolean(resp.ok && data?.ok !== false),
          status: resp.status,
          error: data?.error || (resp.ok ? null : `Request failed (HTTP ${resp.status})`)
        };
      }

      if (!apiRes?.ok) {
        _state = snapshot;
        _selectorCache.clear();
        persistStateBeforeEmit(_state);
        notifyListeners();
        return {
          ok: false,
          rolledBack: true,
          error: apiRes?.error || 'Could not complete friend request. Changes reverted.'
        };
      }

      if (typeof apiCall !== 'function' && _state.dataMode === 'production') {
        try {
          await this.syncRelationships();
        } catch (_e) {}
      }

      return localRes;
    } catch (err) {
      _state = snapshot;
      _selectorCache.clear();
      persistStateBeforeEmit(_state);
      notifyListeners();
      return {
        ok: false,
        rolledBack: true,
        error: err?.message || 'Network error. Changes reverted.'
      };
    } finally {
      _inFlightFriendActions.delete(targetKey);
    }
  },

  async syncRelationships() {
    if (
      _state.dataMode !== 'production' ||
      !_state.session?.loggedIn ||
      typeof fetch !== 'function'
    ) {
      return { ok: false, skipped: true };
    }
    try {
      const resp = await fetch('/api/friends/relationships', {
        method: 'GET',
        credentials: 'same-origin',
        headers: getApiAuthHeaders()
      });
      if (!resp.ok) {
        return { ok: false, status: resp.status };
      }
      const data = await resp.json();
      if (!data?.ok) {
        return { ok: false };
      }
      this.dispatch('SYNC_RELATIONSHIPS', {
        friends: data.friends || [],
        incomingRequests: data.incomingRequests || [],
        outgoingRequests: data.outgoingRequests || [],
        notifications: data.notifications || []
      });
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err?.message || 'Could not refresh relationships' };
    }
  },

  resetToSeed() {
    return this.dispatch('RESET_SEED', {});
  }
};
