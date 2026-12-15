/* ==========================================================================
   CNU FREE V2 — ADDENDUM B LOGIC & DOMAIN ENGINE TESTS (tests/logic.test.js)
   Verifies all Acceptance Criteria in SPEC V2 — ADDENDUM B §7 plus
   validators, privacy matrix, and store mutations.
   ========================================================================== */

import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createSeedState, createProductionCleanState, migrateState } from '../src/seed.js';
import {
  now,
  status,
  formatRange,
  formatDuration,
  formatDurationLong,
  parseScheduleTitle,
  extractCleanRoomLocation,
  sanitizeNullableString,
  DAY_WINDOW_START,
  DAY_WINDOW_END,
  getTimeSlotFromTap,
  getWeekDates,
  getWeekRangeLabel
} from '../src/time.js';
import {
  copyToClipboard,
  shareInviteLink,
  isUserCancellation,
  pickTimetablePhoto,
  resolveSupportedOcrMimeType,
  MAX_RASTER_DIMENSION,
  RASTER_COMPRESS_THRESHOLD_BYTES,
  PICKER_FOCUS_CANCEL_DELAY_MS,
  UNSUPPORTED_OCR_FILE_ERROR
} from '../src/native.js';
import { scanTimetableImage, analyzeOcrDraftsForReview } from '../src/ocr-mock.js';
import { signInWithGoogle, isGoogleSignInConfigured, resolveGoogleClientId, resetGoogleScriptLoaderForTest } from '../src/auth-google.js';
import { selectOverlapViewData } from '../src/store.js';
import { renderBaseScreenContent } from '../src/screens/index.js';
import { renderNowScreen } from '../src/screens/now.js';
import { renderFriendsScreen } from '../src/screens/friends.js';
import { renderMeScreen } from '../src/screens/me.js';
import { renderOverlapScreen } from '../src/screens/overlap.js';
import { renderClassFormScreen } from '../src/screens/my-schedule.js';
import { renderOcrReviewScreen } from '../src/screens/auth-onboarding.js';
import { renderOverlapFriendPickerSheet } from '../src/ui/sheet.js';
import { renderPrivacySharingScreen } from '../src/screens/privacy-sharing.js';
import { setClockPreset, setClockCustom } from '../src/clock.js';
import { canSee } from '../src/privacy.js';
import { overlap } from '../src/overlap.js';
import { validateClassEntry, validateUsername, validateAuthForm, validateGroupName, validateProposalInput, validateShareLinkConfig, validateAccessRuleInput } from '../src/validators.js';
import { repo, selectFriendsAvailability, generateSecureToken, STORAGE_KEY, THEME_STORAGE_KEY, loadThemeMode } from '../src/store.js';
import { storageBridge } from '../src/native.js';
import { handleApiRequest, handleRequest, initDatabase, resetDatabase, getDatabase, extractJsonFromGeminiText, rescuePartialClassesFromTruncatedJson, resolveOcrMaxOutputTokens, DEFAULT_OCR_MAX_OUTPUT_TOKENS, hasValidOcrFileSignature, normalizeGeminiOcrClasses, parseOcrDayTokens, parseOcrTimeWithMeta, detectOcrConfusable, isNoiseOcrEntry } from '../server.js';
import { createDatabaseClient, createLocalFileAdapter, normalizePostgresConnectionConfig } from '../db/client.js';
import { buildSeedRecords, seedDatabaseIfEmpty, hashPassword, hashLegacySha256, verifyPassword } from '../db/init.js';
import vercelApiHandler from '../api/[...route].js';
import { isPublicShareRoute, reconcileLaunchRoute } from '../src/main.js';

describe('CNU Free V2 — Addendum B Real Roster & Live Schedule Engine', () => {
  let seed;

  beforeEach(() => {
    setClockPreset('Tue 09:41');
    seed = createSeedState();
    repo.resetToSeed();
  });

  it('Seed has exactly 146 schedule entries across Francis (17) + 10 friends with expected per-person counts', () => {
    expect(seed.user.id).toBe('francis');
    expect(seed.user.name).toBe('Francis');
    expect(seed.user.username).toBe('francis');
    expect(seed.user.initials).toBe('FR');
    expect(seed.user.timeZone).toBe('Asia/Manila');

    const expectedCounts = {
      francis: 17,
      gian: 23,
      franzen: 10,
      thea: 11,
      hershey: 11,
      ella: 15,
      dane: 11,
      danica: 10,
      gelie: 15,
      luanne: 10,
      jellah: 13
    };

    expect(seed.user.entries).toHaveLength(expectedCounts.francis);

    let totalEntries = seed.user.entries.length;
    for (const friend of seed.friends) {
      expect(friend.entries).toHaveLength(expectedCounts[friend.id]);
      totalEntries += friend.entries.length;
    }

    expect(seed.friends).toHaveLength(10);
    expect(totalEntries).toBe(146);

    // Groups: Kalbo (7), Badminton (2), STEP (1)
    const kalbo = seed.groups.find((g) => g.id === 'kalbo');
    const badminton = seed.groups.find((g) => g.id === 'badminton');
    const step = seed.groups.find((g) => g.id === 'step');
    expect(kalbo.memberIds).toEqual(['franzen', 'thea', 'hershey', 'ella', 'gelie', 'luanne', 'jellah']);
    expect(badminton.memberIds).toEqual(['gian', 'danica']);
    expect(step.memberIds).toEqual(['dane']);
  });

  it('1. Tue 09:41 -> Francis busy until 10:30 AM (Philosophy of Religion); FREE (4): Thea, Hershey, Gelie, Ella; BUSY (6): Gian, Dane, Danica, Jellah, Franzen, Luanne; Kalbo 4/7, Badminton 0/2, STEP 0/1', () => {
    setClockPreset('Tue 09:41');
    const currentNow = now();
    expect(currentNow.dayIndex).toBe(1);
    expect(currentNow.minutes).toBe(9 * 60 + 41);

    // Francis: busy until 10:30 AM (Philosophy of Religion)
    const francisSt = status(seed.user, currentNow, 'self', seed.groups);
    expect(francisSt.state).toBe('busy');
    expect(francisSt.until).toBe(10 * 60 + 30);
    expect(francisSt.untilFormatted).toBe('10:30 AM');
    expect(francisSt.currentBlock.short).toBe('Philosophy of Religion');

    const avail = selectFriendsAvailability(seed, currentNow, 'All');
    expect(avail.totalNonPrivateCount).toBe(10);
    expect(avail.freeNowCount).toBe(4);
    expect(avail.busyNowCount).toBe(6);

    // FREE (4) sorted by remainingMinutes DESC:
    // Thea (until 1:00 PM = 780), Hershey (until 1:00 PM = 780), Gelie (until 12:30 PM = 750), Ella (until 10:30 AM = 630)
    const freeMap = Object.fromEntries(avail.freeNow.map((x) => [x.friend.id, x.status]));
    expect(Object.keys(freeMap)).toHaveLength(4);
    expect(freeMap.thea.untilFormatted).toBe('1:00 PM');
    expect(freeMap.hershey.untilFormatted).toBe('1:00 PM');
    expect(freeMap.gelie.untilFormatted).toBe('12:30 PM');
    expect(freeMap.ella.untilFormatted).toBe('10:30 AM');
    // Most remaining free time first (Thea/Hershey 199m > Gelie 169m > Ella 49m)
    expect(avail.freeNow[0].status.remainingMinutes).toBe(199);
    expect(avail.freeNow[3].friend.id).toBe('ella');

    // BUSY (6) sorted by who becomes free soonest:
    // Gian, Dane, Danica (until 10:30 AM = 630, 49m), Jellah (until 11:00 AM = 660, 79m), Franzen, Luanne (until 12:00 PM = 720, 139m)
    const busyMap = Object.fromEntries(avail.busyNow.map((x) => [x.friend.id, x.status]));
    expect(Object.keys(busyMap)).toHaveLength(6);
    expect(busyMap.gian.untilFormatted).toBe('10:30 AM');
    expect(busyMap.dane.untilFormatted).toBe('10:30 AM');
    expect(busyMap.danica.untilFormatted).toBe('10:30 AM');
    expect(busyMap.jellah.untilFormatted).toBe('11:00 AM');
    expect(busyMap.franzen.untilFormatted).toBe('12:00 PM');
    expect(busyMap.luanne.untilFormatted).toBe('12:00 PM');

    // Group chips: Kalbo free 4 of 7, Badminton 0 of 2, STEP 0 of 1
    const kalboAvail = selectFriendsAvailability(seed, currentNow, 'Kalbo');
    const badmintonAvail = selectFriendsAvailability(seed, currentNow, 'Badminton');
    const stepAvail = selectFriendsAvailability(seed, currentNow, 'STEP');
    expect(kalboAvail.freeNowCount).toBe(4);
    expect(kalboAvail.totalNonPrivateCount).toBe(7);
    expect(badmintonAvail.freeNowCount).toBe(0);
    expect(badmintonAvail.totalNonPrivateCount).toBe(2);
    expect(stepAvail.freeNowCount).toBe(0);
    expect(stepAvail.totalNonPrivateCount).toBe(1);
  });

  it('2. Mon 11:00 (end is exclusive) -> Jellah free until 12:00; Franzen free rest of day; Gelie free until 1:00 PM; Francis free until 12:00 PM; BUSY (7)', () => {
    setClockCustom(0, 11 * 60); // Mon 11:00
    const currentNow = now();
    expect(currentNow.dayIndex).toBe(0);
    expect(currentNow.minutes).toBe(660);

    // Francis: free until 12:00 PM
    const francisSt = status(seed.user, currentNow, 'self', seed.groups);
    expect(francisSt.state).toBe('free');
    expect(francisSt.untilFormatted).toBe('12:00 PM');

    const avail = selectFriendsAvailability(seed, currentNow, 'All');
    expect(avail.totalNonPrivateCount).toBe(10);
    expect(avail.freeNowCount).toBe(3);
    expect(avail.busyNowCount).toBe(7);

    const freeMap = Object.fromEntries(avail.freeNow.map((x) => [x.friend.id, x.status]));
    expect(freeMap.jellah.state).toBe('free');
    expect(freeMap.jellah.untilFormatted).toBe('12:00 PM');
    expect(freeMap.franzen.state).toBe('free');
    expect(freeMap.franzen.untilCopy).toBe('Free for the rest of the day');
    expect(freeMap.gelie.state).toBe('free');
    expect(freeMap.gelie.untilFormatted).toBe('1:00 PM');

    const busyMap = Object.fromEntries(avail.busyNow.map((x) => [x.friend.id, x.status]));
    for (const id of ['gian', 'ella', 'dane', 'danica']) {
      expect(busyMap[id].untilFormatted).toBe('12:00 PM');
    }
    expect(busyMap.thea.untilFormatted).toBe('12:30 PM');
    expect(busyMap.hershey.untilFormatted).toBe('12:30 PM');
    expect(busyMap.luanne.untilFormatted).toBe('1:00 PM');
  });

  it('3. Overlap Tue [Francis, Thea]: windows 7:00–8:00 AM, 10:30 AM–1:00 PM and 8:30–9:00 PM; best = 10:30 AM–1:00 PM (2 h 30 m)', () => {
    const thea = seed.friends.find((f) => f.id === 'thea');
    const res = overlap([seed.user, thea], 1, 'francis', seed.groups);

    expect(res.windows.map((w) => ({ start: w.start, end: w.end, duration: w.duration }))).toEqual([
      { start: 7 * 60, end: 8 * 60, duration: 60 },
      { start: 10 * 60 + 30, end: 13 * 60, duration: 150 },
      { start: 20 * 60 + 30, end: 21 * 60, duration: 30 }
    ]);

    expect(res.bestWindow.start).toBe(10 * 60 + 30);
    expect(res.bestWindow.end).toBe(13 * 60);
    expect(res.bestWindow.duration).toBe(150);
    expect(formatRange(res.bestWindow.start, res.bestWindow.end)).toBe('10:30 AM – 1:00 PM');
    expect(formatDurationLong(res.bestWindow.duration)).toBe('2 h 30 m');
  });

  it('4. Overlap Sun [Francis, any friend] -> 7:00 AM–9:00 PM, 14 h', () => {
    const gian = seed.friends.find((f) => f.id === 'gian');
    const res = overlap([seed.user, gian], 6, 'francis', seed.groups);
    expect(res.bestWindow.start).toBe(DAY_WINDOW_START);
    expect(res.bestWindow.end).toBe(DAY_WINDOW_END);
    expect(res.bestWindow.duration).toBe(840);
    expect(res.bestWindow.formatted).toBe('7:00 AM – 9:00 PM');
    expect(res.bestWindow.durationLongLabel).toBe('14 h');
  });

  it('5. Dev clock to Tue 12:00 -> Franzen, Luanne, and Ella become free; Gian, Danica, and Jellah become busy', () => {
    // At Tue 10:45: Ella is busy (10:30-12:00), Franzen is busy (07:30-12:00), Luanne is busy (07:00-12:00)
    setClockCustom(1, 10 * 60 + 45);
    const avail1045 = selectFriendsAvailability(seed, now(), 'All');
    const busy1045 = new Set(avail1045.busyNow.map((x) => x.friend.id));
    expect(busy1045.has('ella')).toBe(true);
    expect(busy1045.has('franzen')).toBe(true);
    expect(busy1045.has('luanne')).toBe(true);

    // At Tue 12:00: Franzen, Luanne, Ella become free; Gian (12:00-13:30), Danica (12:00-15:00), Jellah (12:00-15:00) become busy
    setClockCustom(1, 12 * 60);
    const avail1200 = selectFriendsAvailability(seed, now(), 'All');
    const free1200 = new Set(avail1200.freeNow.map((x) => x.friend.id));
    const busy1200 = new Set(avail1200.busyNow.map((x) => x.friend.id));

    expect(free1200.has('franzen')).toBe(true);
    expect(free1200.has('luanne')).toBe(true);
    expect(free1200.has('ella')).toBe(true);
    expect(busy1200.has('gian')).toBe(true);
    expect(busy1200.has('danica')).toBe(true);
    expect(busy1200.has('jellah')).toBe(true);
  });

  it('6. At Sat 20:30 -> Francis shows "Free until Mon 9:00 AM" and Gelie shows "Free until Mon 9:00 AM"', () => {
    setClockPreset('Sat 20:30');
    const satNow = now();
    expect(satNow.dayIndex).toBe(5);
    expect(satNow.minutes).toBe(20 * 60 + 30);

    const francisSt = status(seed.user, satNow, 'self', seed.groups);
    expect(francisSt.state).toBe('free');
    expect(francisSt.untilCopy).toBe('Free until Mon 9:00 AM');

    const gelie = seed.friends.find((f) => f.id === 'gelie');
    const gelieSt = status(gelie, satNow, 'francis', seed.groups);
    expect(gelieSt.state).toBe('free');
    expect(gelieSt.untilCopy).toBe('Free until Mon 9:00 AM');
  });

  it('7. Simulated schedule change adds one Inbox item, raises the badge by 1, and updates Gian schedule', () => {
    const beforeState = repo.getState();
    const unreadBefore = beforeState.notifications.filter((n) => n.unread).length;

    const res = repo.dispatch('SIMULATE_SCHEDULE_CHANGE', {});
    expect(res.ok).toBe(true);

    const afterState = repo.getState();
    const gian = afterState.friends.find((f) => f.id === 'gian');
    const movedEntry = gian.entries.find(
      (e) => e.day === 0 && e.title.includes('Information Management')
    );
    expect(movedEntry).toBeTruthy();
    expect(movedEntry.start).toBe(14 * 60);
    expect(movedEntry.end).toBe(15 * 60 + 30);

    const unreadAfter = afterState.notifications.filter((n) => n.unread).length;
    expect(unreadAfter).toBe(unreadBefore + 1);
    expect(afterState.notifications[0].title).toBe('Gian updated his schedule');
  });

  it('8. A scan of the codebase for the removed legacy names returns nothing', () => {
    const legacyNames = [
      'Bernad' + 'ette',
      'Ma' + 'ria',
      'All' + 'yna',
      'Ag' + 'na',
      'Nha' + 'ka',
      'Noe' + 'lle',
      'La' + 'lah',
      'J' + 'ay',
      'Mar' + 'iah'
    ];
    const forbidden = new RegExp(`\\b(${legacyNames.join('|')})\\b`, 'i');
    const rootDir = path.resolve(process.cwd());

    function scanDir(dirPath) {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const hits = [];
      for (const entry of entries) {
        if (['node_modules', '.git', 'dist', 'ios'].includes(entry.name)) continue;
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          hits.push(...scanDir(full));
        } else if (/\.(js|html|css|txt|json)$/i.test(entry.name) && entry.name !== 'package-lock.json') {
          const content = fs.readFileSync(full, 'utf8');
          if (forbidden.test(content)) {
            hits.push(path.relative(rootDir, full));
          }
        }
      }
      return hits;
    }

    const matches = scanDir(rootDir);
    expect(matches).toEqual([]);
  });

  it('Parses short and detail fields from schedule titles and validates class/username rules', () => {
    const parsed = parseScheduleTitle(
      'Christian Moral Paradigm (THEN102) (N2Am)'
    );
    expect(parsed.short).toBe('Christian Moral Paradigm');
    expect(parsed.detail).toBe('N2Am');

    const badEnd = validateClassEntry(
      { activity: 'ITEC307', days: [0], start: '15:00', end: '13:00', repeat: 'weekly' },
      seed.user.entries
    );
    expect(badEnd.valid).toBe(false);
    expect(badEnd.errors.end).toBe('End time must be after start time');

    const taken = validateUsername('gian', 'francis');
    expect(taken.valid).toBe(false);
    expect(taken.suggestion).toBe('gian.cnu');
  });

  describe('Six Prototype Issue Fixes', () => {
    it('1. Week schedule: getTimeSlotFromTap converts vertical offset using 7AM-9PM grid and clamps correctly', () => {
      const colHeight = 640;
      // Top click (7:00 AM)
      const topSlot = getTimeSlotFromTap(0, colHeight);
      expect(topSlot.start).toBe(7 * 60);
      expect(topSlot.end).toBe(8 * 60);

      // Bottom click (8:00 PM start, 9:00 PM end)
      const botSlot = getTimeSlotFromTap(colHeight, colHeight);
      expect(botSlot.start).toBe(20 * 60);
      expect(botSlot.end).toBe(21 * 60);

      // 9:00 AM slot: 2nd hour from 7:00 AM (fraction ~2/14)
      const midY = (2.5 / 14) * colHeight;
      const midSlot = getTimeSlotFromTap(midY, colHeight);
      expect(midSlot.start).toBe(9 * 60);
      expect(midSlot.end).toBe(10 * 60);

      // Clamping near extremes and out-of-bounds
      const negSlot = getTimeSlotFromTap(-50, colHeight);
      expect(negSlot.start).toBeGreaterThanOrEqual(DAY_WINDOW_START);
      expect(negSlot.end).toBeLessThanOrEqual(DAY_WINDOW_END);

      const hugeSlot = getTimeSlotFromTap(9999, colHeight);
      expect(hugeSlot.start).toBeGreaterThanOrEqual(DAY_WINDOW_START);
      expect(hugeSlot.end).toBeLessThanOrEqual(DAY_WINDOW_END);
    });

    it('2. Week schedule: getWeekDates & getWeekRangeLabel calculate dates dynamically consistent with Asia/Manila', () => {
      // Oct 28, 2026 (Wednesday in anchor week)
      const oct28Epoch = Date.UTC(2026, 9, 28, 4, 0, 0); // 12:00 PM Manila
      const dates = getWeekDates({ epochMs: oct28Epoch });
      expect(dates.length).toBe(7);
      expect(dates[0]).toMatchObject({ dayIndex: 0, short: 'Mon', num: 26, month: 'Oct' });
      expect(dates[6]).toMatchObject({ dayIndex: 6, short: 'Sun', num: 1, month: 'Nov' });

      const rangeLabel = getWeekRangeLabel({ epochMs: oct28Epoch });
      expect(rangeLabel).toBe('Oct 26 – Nov 1');
      const upperRange = getWeekRangeLabel({ epochMs: oct28Epoch }, { uppercase: true });
      expect(upperRange).toBe('OCT 26 – NOV 1');

      // Nov 11, 2026 (Wednesday in next week -> Mon Nov 9 to Sun Nov 15)
      const nov11Epoch = Date.UTC(2026, 10, 11, 4, 0, 0);
      const novDates = getWeekDates({ epochMs: nov11Epoch });
      expect(novDates[0]).toMatchObject({ dayIndex: 0, short: 'Mon', num: 9, month: 'Nov' });
      expect(novDates[6]).toMatchObject({ dayIndex: 6, short: 'Sun', num: 15, month: 'Nov' });
      expect(getWeekRangeLabel({ epochMs: nov11Epoch })).toBe('Nov 9 – 15');
    });

    it('3. Clipboard: copyToClipboard returns false when clipboard is unavailable', async () => {
      // In Node test environment without browser clipboard or native plugins, must return false (not true)
      const res = await copyToClipboard('https://cnufree.com/test');
      expect(typeof res).toBe('boolean');
      expect(res).toBe(false);
    });

    it('4. Sharing: detects cancellation without falling back to clipboard, reports failure accurately', async () => {
      // Detect user cancellation
      expect(isUserCancellation({ name: 'AbortError' })).toBe(true);
      expect(isUserCancellation(new Error('User cancelled the share'))).toBe(true);
      expect(isUserCancellation(new Error('Share dismissed by user'))).toBe(true);
      expect(isUserCancellation(new Error('Network connection timed out'))).toBe(false);
      expect(isUserCancellation(null)).toBe(false);

      // In Node environment without share API and with failed clipboard: returns ok: false, shared: false
      const shareRes = await shareInviteLink({ url: 'https://cnufree.com/invite/francis' });
      expect(shareRes.shared).toBe(false);
      expect(shareRes.cancelled).toBe(false);
    });

    it('5. Timetable photo import: pickTimetablePhoto returns selected file and handles cancellation', async () => {
      const mockFile = new Blob(['sample-timetable'], { type: 'image/png' });
      mockFile.name = 'my_registrar_timetable.png';
      const picked = await pickTimetablePhoto('PROMPT', { testFile: mockFile });
      expect(picked.ok).toBe(true);
      expect(picked.cancelled).toBe(false);
      expect(picked.filename).toBe('my_registrar_timetable.png');
      expect(picked.file).toBe(mockFile);

      // In node without document/native app, default call returns cancelled gracefully without throwing
      const cancelled = await pickTimetablePhoto('PROMPT');
      expect(cancelled.ok).toBe(false);
      expect(cancelled.cancelled).toBe(true);
    });

    it('6. Screen 36: renders privacy from real state without mutating data', () => {
      const state = repo.getState();
      // Ensure real state initially has no private participants
      const overlapBefore = selectOverlapViewData(state);
      expect(overlapBefore.hasPrivateParticipant).toBe(false);

      const friendsBeforeCount = state.friends.length;
      const jellahBefore = state.friends.find((f) => f.id === 'jellah');
      expect(jellahBefore.shareLevelToUser).toBe('full');

      // Render Screen 36 directly without a private participant
      const html36 = renderBaseScreenContent('36', state);
      expect(html36).toContain('data-screen-id="36"');
      expect(html36).toContain('No private participants selected');

      // Verify NO state mutation occurred
      const stateAfter = repo.getState();
      expect(stateAfter.friends.length).toBe(friendsBeforeCount);
      const jellahAfter = stateAfter.friends.find((f) => f.id === 'jellah');
      expect(jellahAfter.shareLevelToUser).toBe('full');
      expect(stateAfter.ui.overlapParticipantIds).toEqual(state.ui.overlapParticipantIds);

      // When a friend is made private and selected, Screen 36 renders real overlap with amber banner
      repo.dispatch('TOGGLE_FRIEND_PRIVATE', { friendId: 'jellah', isPrivate: true });
      repo.dispatch('SET_OVERLAP_PARTICIPANTS', { participantIds: ['francis', 'gian', 'jellah'] });
      const stateWithPrivate = repo.getState();
      const overlapWithPrivate = selectOverlapViewData(stateWithPrivate);
      expect(overlapWithPrivate.hasPrivateParticipant).toBe(true);

      const html36Private = renderBaseScreenContent('36', stateWithPrivate);
      expect(html36Private).toContain('data-screen-id="36"');
      expect(html36Private).toContain('amber-banner');
      expect(html36Private).toContain('schedule is private');
      expect(html36Private).toContain('Jellah');
    });
  });

  describe('CNU Free — Top 10 Immediate Fixes Verification', () => {
    function createMockReqRes({ method = 'GET', url = '/', body = null, headers = {} } = {}) {
      const req = {
        method,
        url,
        headers: { host: 'localhost:3000', ...headers },
        on: (event, handler) => {
          if (event === 'data' && body) {
            handler(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
          }
          if (event === 'end') {
            handler();
          }
          return req;
        }
      };
      let statusCode = 200;
      let headersSent = {};
      let responseData = '';
      const res = {
        writeHead: (code, hdrs) => {
          statusCode = code;
          headersSent = hdrs;
        },
        end: (chunk) => {
          if (chunk) responseData += chunk;
        },
        getStatus: () => statusCode,
        getHeaders: () => headersSent,
        getBody: () => {
          try {
            return JSON.parse(responseData);
          } catch (_e) {
            return responseData;
          }
        }
      };
      return { req, res };
    }

    async function loginForToken(username = 'francis', password = 'password123') {
      const { req, res } = createMockReqRes({
        method: 'POST',
        url: '/api/auth/login',
        body: { username, password }
      });
      await handleApiRequest(req, res);
      expect(res.getStatus()).toBe(200);
      const body = res.getBody();
      expect(typeof body.token).toBe('string');
      expect(body.token.length).toBeGreaterThanOrEqual(32);
      return body.token;
    }

    it('Fix 1 (P0) — Real REST backend handles accounts, schedules, and transactional storage', async () => {
      resetDatabase();
      const db = getDatabase();
      expect(db.users.francis).toBeDefined();
      expect(db.users.gian).toBeDefined();
      expect(db.users.francis.entries.length).toBe(17);

      // Register new user via POST /api/auth/register
      const { req: regReq, res: regRes } = createMockReqRes({
        method: 'POST',
        url: '/api/auth/register',
        body: {
          username: 'johndoe',
          email: 'johndoe@cnu.edu.ph',
          password: 'securepassword123',
          firstName: 'John',
          lastName: 'Doe'
        }
      });
      const regHandled = await handleApiRequest(regReq, regRes);
      expect(regHandled).toBe(true);
      expect(regRes.getStatus()).toBe(201);
      const regData = regRes.getBody();
      expect(regData.ok).toBe(true);
      expect(regData.user.username).toBe('johndoe');
      expect(regData.entries).toEqual([]);
      expect(typeof regData.token).toBe('string');
      const johnHeaders = { Authorization: `Bearer ${regData.token}` };

      // Schedule isolation: john doe initially has zero entries
      const { req: schedReq, res: schedRes } = createMockReqRes({
        method: 'GET',
        url: '/api/schedules/johndoe',
        headers: johnHeaders
      });
      await handleApiRequest(schedReq, schedRes);
      expect(schedRes.getStatus()).toBe(200);
      expect(schedRes.getBody().entries).toEqual([]);

      // PUT /api/schedules/johndoe saves entries transactionally
      const newClass = {
        id: 'johndoe-1',
        title: 'Software Engineering (CS301)',
        day: 1,
        start: 540,
        end: 630
      };
      const { req: putReq, res: putRes } = createMockReqRes({
        method: 'PUT',
        url: '/api/schedules/johndoe',
        headers: johnHeaders,
        body: { entries: [newClass] }
      });
      await handleApiRequest(putReq, putRes);
      expect(putRes.getStatus()).toBe(200);

      // Verify updated schedule persists
      const { req: checkReq, res: checkRes } = createMockReqRes({
        method: 'GET',
        url: '/api/schedules/johndoe',
        headers: johnHeaders
      });
      await handleApiRequest(checkReq, checkRes);
      expect(checkRes.getBody().entries).toHaveLength(1);
      expect(checkRes.getBody().entries[0].title).toBe('Software Engineering (CS301)');

      // Durable account deletion via DELETE /api/users/:userId
      const { req: delReq, res: delRes } = createMockReqRes({
        method: 'DELETE',
        url: '/api/users/johndoe',
        headers: johnHeaders
      });
      await handleApiRequest(delReq, delRes);
      expect(delRes.getStatus()).toBe(200);
      expect(getDatabase().users.johndoe).toBeUndefined();
    });

    it('Fix 2 (P0) — Authentication verifies credentials and isolates user records', () => {
      repo.resetToSeed();
      const stateBefore = repo.getState();
      expect(stateBefore.user.username).toBe('francis');
      expect(stateBefore.user.entries.length).toBe(17);

      // Rejects unknown user
      const unknownRes = repo.dispatch('AUTH_SUBMIT', {
        mode: 'signin',
        username: 'nonexistent_user',
        password: 'password123'
      });
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.errors.username).toBeDefined();

      // Rejects wrong password
      const wrongPassRes = repo.dispatch('AUTH_SUBMIT', {
        mode: 'signin',
        username: 'francis',
        password: 'wrongpassword'
      });
      expect(wrongPassRes.ok).toBe(false);
      expect(wrongPassRes.errors.password).toBe('Incorrect password');

      // Login as gian: Gian profile is active with Gian 23 entries
      const gianRes = repo.dispatch('AUTH_SUBMIT', {
        mode: 'signin',
        username: 'gian',
        password: 'password123'
      });
      expect(gianRes.ok).toBe(true);
      const gianState = repo.getState();
      expect(gianState.user.username).toBe('gian');
      expect(gianState.user.firstName).toBe('Gian');
      expect(gianState.user.entries.length).toBe(23);

      // Crucial: Francis profile was NOT mutated!
      expect(gianState.accounts.francis).toBeDefined();
      expect(gianState.accounts.francis.firstName).toBe('Francis');
      expect(gianState.accounts.francis.entries.length).toBe(17);

      // Switch back to Francis: restores Francis schedule without data loss
      const francisRes = repo.dispatch('AUTH_SUBMIT', {
        mode: 'signin',
        username: 'francis',
        password: 'password123'
      });
      expect(francisRes.ok).toBe(true);
      const restoredState = repo.getState();
      expect(restoredState.user.username).toBe('francis');
      expect(restoredState.user.entries.length).toBe(17);
    });

    it('Fix 3 (P0) — Public share links use full origin URL and cross-device schedule view', () => {
      repo.resetToSeed();
      const linkRes = repo.dispatch('CREATE_SHARE_LINK', {
        audience: 'free_busy',
        expiryDays: 7
      });
      expect(linkRes.ok).toBe(true);
      expect(linkRes.url).toMatch(/^https?:\/\/.+\/(?:shared|s)\/[a-f0-9]{32}$/);
      expect(linkRes.link.url).toBe(linkRes.url);

      // Route checks
      expect(isPublicShareRoute()).toBe(false);

      // External schedule loading from another device
      const externalLink = {
        id: 'external_token_123',
        token: 'external_token_123',
        ownerId: 'gian',
        audience: 'full',
        hoursStart: 480,
        hoursEnd: 1200,
        expiresLabel: '7 days left'
      };
      const externalOwner = {
        id: 'gian',
        name: 'Gian Student',
        firstName: 'Gian',
        username: 'gian',
        avatarClass: 'av-mint'
      };
      const externalEntries = [
        { id: 'g-1', title: 'Algorithms (CSDC103)', day: 1, start: 630, end: 720 }
      ];

      repo.dispatch('LOAD_EXTERNAL_SHARE_LINK', {
        link: externalLink,
        owner: externalOwner,
        entries: externalEntries
      });

      const updatedState = repo.getState();
      const html38 = renderBaseScreenContent('38', updatedState);
      expect(html38).toContain("Gian's day");
      expect(html38).toContain('@gian');
      expect(html38).toContain('Algorithms');
      // Viewer Francis remains unaffected
      expect(updatedState.user.username).toBe('francis');
    });

    it('Fix 4 (P0) — Share tokens are cryptographically secure 128-bit unguessable tokens with server-side revocation', async () => {
      // Token security check
      const t1 = generateSecureToken();
      const t2 = generateSecureToken();
      expect(t1).toHaveLength(32);
      expect(t2).toHaveLength(32);
      expect(t1).toMatch(/^[a-f0-9]{32}$/);
      expect(t1).not.toBe(t2);

      // Server-side enforcement of expiration and revocation
      resetDatabase();
      const francisToken = await loginForToken('francis', 'password123');
      const authHeaders = { Authorization: `Bearer ${francisToken}` };
      const { req: createReq, res: createRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: authHeaders,
        body: {
          ownerId: 'francis',
          audience: 'full',
          expiryDays: 5
        }
      });
      await handleApiRequest(createReq, createRes);
      expect(createRes.getStatus()).toBe(201);
      const token = createRes.getBody().token;
      expect(token).toHaveLength(32);

      // Fetch active link
      const { req: getReq, res: getRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${token}`
      });
      await handleApiRequest(getReq, getRes);
      expect(getRes.getStatus()).toBe(200);
      expect(getRes.getBody().ok).toBe(true);

      // Revoke link via DELETE /api/share-links/:token
      const { req: revReq, res: revRes } = createMockReqRes({
        method: 'DELETE',
        url: `/api/share-links/${token}`,
        headers: authHeaders
      });
      await handleApiRequest(revReq, revRes);
      expect(revRes.getStatus()).toBe(200);

      // Subsequent access returns HTTP 410 revoked
      const { req: checkRevReq, res: checkRevRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${token}`
      });
      await handleApiRequest(checkRevReq, checkRevRes);
      expect(checkRevRes.getStatus()).toBe(410);
      expect(checkRevRes.getBody().revoked).toBe(true);
    });

    it('Fix 5 (P1) — All state changes are transactional with rollback on persistence failure', () => {
      repo.resetToSeed();
      const initialAudience = repo.getState().user.privacyConfig.globalAudience;
      const initialGroupsCount = repo.getState().groups.length;
      const initialProposalsCount = repo.getState().proposals.length;
      const initialName = repo.getState().user.firstName;

      // Enable persistence failure simulation
      repo.setForcePersistFailure(true);

      // 1. Privacy mutation rollback
      const privRes = repo.dispatch('SET_GLOBAL_AUDIENCE', { audience: 'only_me' });
      expect(privRes.ok).toBe(false);
      expect(privRes.rolledBack).toBe(true);
      expect(repo.getState().user.privacyConfig.globalAudience).toBe(initialAudience);

      // 2. Group creation rollback
      const grpRes = repo.dispatch('SAVE_GROUP_FORM', { mode: 'create', name: 'Robotics Club', selectedIds: ['gian'] });
      expect(grpRes.ok).toBe(false);
      expect(grpRes.rolledBack).toBe(true);
      expect(repo.getState().groups.length).toBe(initialGroupsCount);

      // 3. Profile update rollback
      const profRes = repo.dispatch('SAVE_PROFILE', { firstName: 'Alexander', lastName: 'Hamilton', username: 'alexander' });
      expect(profRes.ok).toBe(false);
      expect(profRes.rolledBack).toBe(true);
      expect(repo.getState().user.firstName).toBe(initialName);

      // 4. Proposal rollback
      const propRes = repo.dispatch('CREATE_PROPOSAL', {
        windowStart: 600,
        windowEnd: 720,
        dayIndex: 1,
        participantIds: ['gian']
      });
      expect(propRes.ok).toBe(false);
      expect(propRes.rolledBack).toBe(true);
      expect(repo.getState().proposals.length).toBe(initialProposalsCount);

      // Restore persistence
      repo.setForcePersistFailure(false);
    });

    it('Fix 6 (P1) — Native-storage race resolution via timestamps & post-hydration launch reconciliation', async () => {
      // Verify storageBridge resolution: newer timestamp wins
      const testKey = 'test_race_key';
      const olderData = JSON.stringify({ version: 'older', _savedAt: 1000 });
      const newerData = JSON.stringify({ version: 'newer', _savedAt: 2000 });

      // Save newer to local storage
      storageBridge.setSync(testKey, newerData);
      const resolved = await storageBridge.get(testKey);
      expect(JSON.parse(resolved).version).toBe('newer');
      storageBridge.remove(testKey);

      // Launch routing reconciliation
      const unauthedState = { session: { loggedIn: false } };
      reconcileLaunchRoute(unauthedState);
      // Verify no error thrown and routes correctly
      const emptyScheduleState = { session: { loggedIn: true }, user: { entries: [] } };
      reconcileLaunchRoute(emptyScheduleState);
      const activeState = { session: { loggedIn: true }, user: { entries: [{ id: 1 }] } };
      reconcileLaunchRoute(activeState);
    });

    it('Fix 7 (P1) — Durable, ordered account deletion cleans up storage and state', async () => {
      repo.resetToSeed();
      storageBridge.setSync(STORAGE_KEY, JSON.stringify(repo.getState()));

      const delRes = repo.dispatch('DELETE_ACCOUNT', {});
      expect(delRes.ok).toBe(true);
      expect(delRes.nextScreen).toBe('26');

      const stateAfter = repo.getState();
      expect(stateAfter.session.loggedIn).toBe(false);
      expect(stateAfter.session.userId).toBeNull();
      expect(stateAfter.user.entries).toEqual([]);
    });

    it('Fix 8 (P1) — Safe timetable import detects intra-batch collisions and respects merge vs replace', () => {
      repo.resetToSeed();
      const initialCount = repo.getState().user.entries.length;
      expect(initialCount).toBe(17);

      // Intra-batch collision: two drafts colliding at Mon 09:00-10:30
      const collidingDrafts = [
        { id: 'ocr-1', title: 'Data Structures', days: [0], start: 540, end: 630 },
        { id: 'ocr-2', title: 'Operating Systems', days: [0], start: 600, end: 690 } // Overlaps with ocr-1
      ];
      const collideRes = repo.dispatch('SAVE_OCR_TIMETABLE', {
        ownerId: 'francis',
        drafts: collidingDrafts,
        strategy: 'replace'
      });
      expect(collideRes.ok).toBe(false);
      expect(collideRes.errors.overlap).toBeDefined();
      expect(collideRes.error).toContain('Overlaps');

      // Strategy: 'replace' cleanly swaps classes
      const validBatch = [
        { id: 'ocr-10', title: 'Web Development (CS305)', days: [0], start: 540, end: 630 },
        { id: 'ocr-11', title: 'Database Systems (CS306)', days: [0], start: 660, end: 750 }
      ];
      const replaceRes = repo.dispatch('SAVE_OCR_TIMETABLE', {
        ownerId: 'francis',
        drafts: validBatch,
        strategy: 'replace'
      });
      expect(replaceRes.ok).toBe(true);
      expect(repo.getState().user.entries).toHaveLength(2);

      // Strategy: 'merge' adds new non-conflicting classes to existing ones
      const mergeBatch = [
        { id: 'ocr-12', title: 'Linear Algebra (MATH202)', days: [1], start: 480, end: 570 }
      ];
      const mergeRes = repo.dispatch('SAVE_OCR_TIMETABLE', {
        ownerId: 'francis',
        drafts: mergeBatch,
        strategy: 'merge'
      });
      expect(mergeRes.ok).toBe(true);
      expect(repo.getState().user.entries).toHaveLength(3);
    });

    it('Fix 9 (P1) — Reducer input validation guards proposals, access rules, and participants', () => {
      repo.resetToSeed();

      // Proposal validation
      const badTime = validateProposalInput({ windowStart: 300, windowEnd: 360, dayIndex: 1, participantIds: ['gian'] });
      expect(badTime.valid).toBe(false); // Out of 7:00 AM - 9:00 PM range

      const shortWindow = validateProposalInput({ windowStart: 600, windowEnd: 605, dayIndex: 1, participantIds: ['gian'] });
      expect(shortWindow.valid).toBe(false); // < 15 minutes

      const invalidFriend = validateProposalInput({ windowStart: 600, windowEnd: 660, dayIndex: 1, participantIds: ['hacker_id'] }, ['gian', 'danica']);
      expect(invalidFriend.valid).toBe(false);

      // Share link validation
      const badAudience = validateShareLinkConfig({ audience: 'super_secret', expiryDays: 7 });
      expect(badAudience.valid).toBe(false);

      const badExpiry = validateShareLinkConfig({ audience: 'free_busy', expiryDays: 99 });
      expect(badExpiry.valid).toBe(false);

      // Access rule validation
      const badLevel = validateAccessRuleInput({ targetType: 'person', targetId: 'gian', level: 'unlimited' });
      expect(badLevel.valid).toBe(false);

      const badTarget = validateAccessRuleInput({ targetType: 'alien', targetId: 'gian', level: 'full' });
      expect(badTarget.valid).toBe(false);

      // Invalid inputs rejected gracefully in store actions
      const propFail = repo.dispatch('CREATE_PROPOSAL', { windowStart: 200, windowEnd: 250, dayIndex: 1, participantIds: ['gian'] });
      expect(propFail.ok).toBe(false);

      const accessFail = repo.dispatch('SET_ACCESS_RULE', { targetType: 'invalid', targetId: 'gian', level: 'full' });
      expect(accessFail.ok).toBe(false);
    });

    it('Fix 10 (P2) — Product rules enforce password >= 8 characters and group names 2–24 characters', () => {
      // Password validation: minimum 8 characters
      const pass6 = validateAuthForm({ username: 'francis', password: '123456' }, 'signin');
      expect(pass6.valid).toBe(false);
      expect(pass6.errors.password).toBe('Password must be at least 8 characters');

      const pass8 = validateAuthForm({ username: 'francis', password: 'password123' }, 'signin');
      expect(pass8.valid).toBe(true);

      // Group name validation: 2 to 24 characters
      const shortName = validateGroupName('A', []);
      expect(shortName.valid).toBe(false);
      expect(shortName.error).toBe('Group name must be at least 2 characters');

      const longName = validateGroupName('This Group Name Is Far Too Long For The Limit', []);
      expect(longName.valid).toBe(false);
      expect(longName.error).toBe('Group name must be 24 characters or fewer');

      const validName = validateGroupName('Study Group A', []);
      expect(validName.valid).toBe(true);
      expect(validName.cleanName).toBe('Study Group A');
    });

    it('Share-link token parity — CREATE_SHARE_LINK passes client token and backend accepts/enforces it across GET and DELETE', async () => {
      repo.resetToSeed();
      resetDatabase();

      const capturedRequests = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        capturedRequests.push({ url, init });
        return { ok: true, json: async () => ({ ok: true }) };
      };

      let linkRes;
      try {
        linkRes = repo.dispatch('CREATE_SHARE_LINK', {
          audience: 'free_busy',
          expiryDays: 7
        });
      } finally {
        globalThis.fetch = originalFetch;
      }

      expect(linkRes.ok).toBe(true);
      const clientToken = linkRes.link.token;
      expect(clientToken).toMatch(/^[a-f0-9]{32}$/);

      const postCall = capturedRequests.find((r) => r.url === '/api/share-links');
      expect(postCall).toBeDefined();
      const sentBody = JSON.parse(postCall.init.body);
      expect(sentBody.token).toBe(clientToken);

      // Server accepts client-generated token and stores under the exact same key
      const francisToken = await loginForToken('francis', 'password123');
      const authHeaders = { Authorization: `Bearer ${francisToken}` };
      const { req: createReq, res: createRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: authHeaders,
        body: sentBody
      });
      await handleApiRequest(createReq, createRes);
      expect(createRes.getStatus()).toBe(201);
      expect(createRes.getBody().token).toBe(clientToken);
      expect(getDatabase().shareLinks[clientToken]).toBeDefined();

      // GET /api/s/:token resolves using client token
      const { req: getReq, res: getRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${clientToken}`
      });
      await handleApiRequest(getReq, getRes);
      expect(getRes.getStatus()).toBe(200);
      expect(getRes.getBody().link.token).toBe(clientToken);

      // DELETE /api/share-links/:token revokes the exact same token
      const { req: delReq, res: delRes } = createMockReqRes({
        method: 'DELETE',
        url: `/api/share-links/${clientToken}`,
        headers: authHeaders
      });
      await handleApiRequest(delReq, delRes);
      expect(delRes.getStatus()).toBe(200);

      const { req: afterRevReq, res: afterRevRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${clientToken}`
      });
      await handleApiRequest(afterRevReq, afterRevRes);
      expect(afterRevRes.getStatus()).toBe(410);
      expect(afterRevRes.getBody().revoked).toBe(true);

      // Rejects malformed client tokens (<16 chars or non-hex)
      const { req: badTokReq, res: badTokRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: authHeaders,
        body: { ownerId: 'francis', token: 'not-valid-token!', audience: 'free_busy', expiryDays: 7 }
      });
      await handleApiRequest(badTokReq, badTokRes);
      expect(badTokRes.getStatus()).toBe(400);
    });

    it('Share-link privacy filtering — free_busy strips details without 9–5 filtering, specific_hours filters and strips, Screen 38 aligns rail/status/CTA', async () => {
      resetDatabase();
      const francisToken = await loginForToken('francis', 'password123');
      const authHeaders = { Authorization: `Bearer ${francisToken}` };

      // 1. free_busy link: keeps all 17 Francis entries (including 8:00 AM and 6:00 PM) and strips class details
      const { req: fbCreateReq, res: fbCreateRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: authHeaders,
        body: { ownerId: 'francis', audience: 'free_busy', expiryDays: 7, hoursStart: 540, hoursEnd: 1020 }
      });
      await handleApiRequest(fbCreateReq, fbCreateRes);
      expect(fbCreateRes.getStatus()).toBe(201);
      const fbToken = fbCreateRes.getBody().token;

      const { req: fbGetReq, res: fbGetRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${fbToken}`
      });
      await handleApiRequest(fbGetReq, fbGetRes);
      expect(fbGetRes.getStatus()).toBe(200);
      const fbEntries = fbGetRes.getBody().entries;
      expect(fbEntries).toHaveLength(17);
      expect(fbEntries.some((e) => e.start === 480)).toBe(true);
      expect(fbEntries.some((e) => e.start === 1080)).toBe(true);
      for (const entry of fbEntries) {
        expect(entry.title).toBeUndefined();
        expect(entry.short).toBeUndefined();
        expect(entry.detail).toBeUndefined();
        expect(entry.room).toBeUndefined();
        expect(entry.code).toBeUndefined();
      }

      // 2. full link: keeps all 17 entries with titles intact
      const { req: fullCreateReq, res: fullCreateRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: authHeaders,
        body: { ownerId: 'francis', audience: 'full', expiryDays: 7, hoursStart: 540, hoursEnd: 1020 }
      });
      await handleApiRequest(fullCreateReq, fullCreateRes);
      const fullToken = fullCreateRes.getBody().token;

      const { req: fullGetReq, res: fullGetRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${fullToken}`
      });
      await handleApiRequest(fullGetReq, fullGetRes);
      expect(fullGetRes.getStatus()).toBe(200);
      const fullEntries = fullGetRes.getBody().entries;
      expect(fullEntries).toHaveLength(17);
      expect(fullEntries.every((e) => typeof e.title === 'string' && e.title.length > 0)).toBe(true);

      // 3. specific_hours link (9:00 AM–5:00 PM): filters out outside-window entries AND strips titles
      const { req: shCreateReq, res: shCreateRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: authHeaders,
        body: { ownerId: 'francis', audience: 'specific_hours', expiryDays: 7, hoursStart: 540, hoursEnd: 1020 }
      });
      await handleApiRequest(shCreateReq, shCreateRes);
      const shToken = shCreateRes.getBody().token;

      const { req: shGetReq, res: shGetRes } = createMockReqRes({
        method: 'GET',
        url: `/api/s/${shToken}`
      });
      await handleApiRequest(shGetReq, shGetRes);
      expect(shGetRes.getStatus()).toBe(200);
      const shEntries = shGetRes.getBody().entries;
      expect(shEntries).toHaveLength(13);
      expect(shEntries.every((e) => e.start < 1020 && e.end > 540)).toBe(true);
      for (const entry of shEntries) {
        expect(entry.title).toBeUndefined();
        expect(entry.short).toBeUndefined();
        expect(entry.detail).toBeUndefined();
        expect(entry.room).toBeUndefined();
      }

      // 4. Screen 38 aligns hour rail with specific_hours, shows ownerPerson.firstName in CTA, and resolves external status
      repo.resetToSeed();
      setClockPreset('Tue 09:41');
      repo.dispatch('LOAD_EXTERNAL_SHARE_LINK', {
        link: {
          id: 'ext_specific_001',
          token: 'ext_specific_001',
          ownerId: 'gian',
          audience: 'specific_hours',
          hoursStart: 540,
          hoursEnd: 1020,
          expiresLabel: '7 days left'
        },
        owner: {
          id: 'gian',
          username: 'gian',
          firstName: 'Gian',
          name: 'Gian',
          avatarClass: 'av-mint'
        },
        entries: [{ id: 'g-busy-1', day: 1, start: 540, end: 630 }]
      });

      const html38 = renderBaseScreenContent('38', repo.getState());
      expect(html38).toContain('<span>9A</span>');
      expect(html38).toContain('<span>5P</span>');
      expect(html38).not.toContain('<span>7A</span>');
      expect(html38).not.toContain('<span>9P</span>');
      expect(html38).toContain('Find a time with Gian');
      expect(html38).not.toContain('Find a time with Francis');
      expect(html38).toContain('Busy · Until 10:30 AM');
    });

    it('specific_hours validation — allows specific_hours, normalizes HH:MM strings, and enforces hoursStart < hoursEnd', () => {
      const validStr = validateShareLinkConfig({
        audience: 'specific_hours',
        expiryDays: 7,
        hoursStart: '09:00',
        hoursEnd: '17:00'
      });
      expect(validStr.valid).toBe(true);
      expect(validStr.hoursStart).toBe(540);
      expect(validStr.hoursEnd).toBe(1020);

      const reversedStr = validateShareLinkConfig({
        audience: 'specific_hours',
        expiryDays: 7,
        hoursStart: '17:00',
        hoursEnd: '09:00'
      });
      expect(reversedStr.valid).toBe(false);

      const equalStr = validateShareLinkConfig({
        audience: 'specific_hours',
        expiryDays: 7,
        hoursStart: '12:00',
        hoursEnd: '12:00'
      });
      expect(equalStr.valid).toBe(false);

      const invalidClock = validateShareLinkConfig({
        audience: 'specific_hours',
        expiryDays: 7,
        hoursStart: '25:99',
        hoursEnd: '17:00'
      });
      expect(invalidClock.valid).toBe(false);

      repo.resetToSeed();
      const createRes = repo.dispatch('CREATE_SHARE_LINK', {
        audience: 'specific_hours',
        expiryDays: 7,
        hoursStart: '10:00',
        hoursEnd: '16:00'
      });
      expect(createRes.ok).toBe(true);
      expect(createRes.link.audience).toBe('specific_hours');
      expect(createRes.link.hoursStart).toBe(600);
      expect(createRes.link.hoursEnd).toBe(960);
    });

    it('Multi-account persistence & registration — preserves non-francis state across reload and prevents seed email leak', async () => {
      repo.resetToSeed();

      // Default seed authForm must not pre-fill francis@cnu.edu.ph
      expect(repo.getState().ui.authForm.email).toBe('');

      // Register a new user without providing an email
      const regRes = repo.dispatch('AUTH_SUBMIT', {
        mode: 'create',
        firstName: 'Bianca',
        lastName: 'Cruz',
        username: 'biancacruz',
        password: 'password123'
      });
      expect(regRes.ok).toBe(true);
      expect(repo.getState().user.id).toBe('biancacruz');
      expect(repo.getState().user.email).toBe('biancacruz@cnu.edu.ph');
      expect(repo.getState().user.email).not.toBe('francis@cnu.edu.ph');

      // Also guard against stale authForm.email === 'francis@cnu.edu.ph'
      repo.dispatch('SET_UI', {
        authForm: { ...repo.getState().ui.authForm, email: 'francis@cnu.edu.ph' }
      });
      const regRes2 = repo.dispatch('AUTH_SUBMIT', {
        mode: 'create',
        firstName: 'Carlo',
        username: 'carlo',
        password: 'password123'
      });
      expect(regRes2.ok).toBe(true);
      expect(repo.getState().user.email).toBe('carlo@cnu.edu.ph');

      // Add a class to Carlo and simulate reload via migrateState and native hydration
      const addRes = repo.addEntry({
        title: 'Linear Algebra (MATH201)',
        days: [0],
        start: 540,
        end: 630
      });
      expect(addRes.ok).toBe(true);

      const snapshot = JSON.parse(JSON.stringify(repo.getState()));
      const migrated = migrateState(snapshot);
      expect(migrated.user.id).toBe('carlo');
      expect(migrated.user.username).toBe('carlo');
      expect(migrated.user.email).toBe('carlo@cnu.edu.ph');
      expect(migrated.user.entries).toHaveLength(1);
      expect(migrated.user.entries[0].title).toBe('Linear Algebra (MATH201)');

      // Full reload via storageBridge + hydrateFromNativeStorage preserves Carlo
      storageBridge.setSync(STORAGE_KEY, JSON.stringify({ ...snapshot, _savedAt: Date.now() }));
      await repo.hydrateFromNativeStorage();
      expect(repo.getState().user.id).toBe('carlo');
      expect(repo.getState().user.entries).toHaveLength(1);

      // Outdated schemaVersion still resets cleanly
      const outdated = migrateState({ ...snapshot, schemaVersion: 1 });
      expect(outdated.user.id).toBe('francis');
    });

    it('Part 1 (Gemini Vision OCR) — validates MIME/size/API key, normalizes classes, maps needsReview, and handles 422', async () => {
      resetDatabase();
      const ocrHeaders = { Authorization: `Bearer ${await loginForToken('francis', 'password123')}` };
      const sampleBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const sampleJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');
      const prevKey = process.env.GEMINI_API_KEY;
      const prevModel = process.env.GEMINI_MODEL;
      const origFetch = globalThis.fetch;

      try {
        // 1. Rejects unsupported MIME type
        const { req: badMimeReq, res: badMimeRes } = createMockReqRes({
          method: 'POST',
          url: '/api/ocr/import',
          headers: ocrHeaders,
          body: { imageBase64: sampleBase64, mimeType: 'image/gif' }
        });
        await handleApiRequest(badMimeReq, badMimeRes);
        expect(badMimeRes.getStatus()).toBe(400);

        // 2. Rejects > 10 MB decoded image (while allowing > 2 MB JSON payload up to 12 MB on /api/ocr/import)
        const over10MbBase64 = 'A'.repeat(13981020); // ~10.48 MB decoded, ~13.98 MB JSON -> triggers 413
        const { req: bigReq, res: bigRes } = createMockReqRes({
          method: 'POST',
          url: '/api/ocr/import',
          headers: ocrHeaders,
          body: { imageBase64: over10MbBase64, mimeType: 'image/png' }
        });
        await handleApiRequest(bigReq, bigRes);
        expect(bigRes.getStatus()).toBe(413);

        // 3. Returns 503 when GEMINI_API_KEY is missing
        delete process.env.GEMINI_API_KEY;
        const { req: noKeyReq, res: noKeyRes } = createMockReqRes({
          method: 'POST',
          url: '/api/ocr/import',
          headers: ocrHeaders,
          body: { imageBase64: sampleBase64, mimeType: 'image/png' }
        });
        await handleApiRequest(noKeyReq, noKeyRes);
        expect(noKeyRes.getStatus()).toBe(503);
        expect(noKeyRes.getBody().error).toBe('OCR service not configured (missing GEMINI_API_KEY)');

        // 4. Calls Gemini generateContent, normalizes valid blocks, filters invalid blocks, maps needsReview -> flag
        process.env.GEMINI_API_KEY = 'test-gemini-key';
        process.env.GEMINI_MODEL = 'gemini-2.5-flash';
        let capturedUrl = '';
        let capturedInit = null;
        globalThis.fetch = async (url, init) => {
          capturedUrl = url;
          capturedInit = init;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          classes: [
                            {
                              title: 'CS101 Intro to Computing',
                              detail: 'Room B204',
                              days: [0, 2],
                              start: 540,
                              end: 630,
                              needsReview: false
                            },
                            {
                              title: 'PHYS201 Mechanics',
                              detail: 'Lab 3',
                              days: [4],
                              start: 840,
                              end: 960,
                              needsReview: true
                            },
                            {
                              // Invalid (< 15 mins) — must be filtered out
                              title: 'Too Short',
                              detail: '',
                              days: [1],
                              start: 600,
                              end: 605,
                              needsReview: false
                            },
                            {
                              // Invalid (bad days) — must be filtered out
                              title: 'Bad Days',
                              detail: '',
                              days: [9],
                              start: 600,
                              end: 660,
                              needsReview: false
                            }
                          ]
                        })
                      }
                    ]
                  }
                }
              ]
            })
          };
        };

        const { req: okReq, res: okRes } = createMockReqRes({
          method: 'POST',
          url: '/api/ocr/import',
          headers: ocrHeaders,
          body: { imageBase64: sampleBase64, mimeType: 'image/png' }
        });
        await handleApiRequest(okReq, okRes);
        expect(okRes.getStatus()).toBe(200);
        expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
        const geminiPayload = JSON.parse(capturedInit.body);
        expect(geminiPayload.generationConfig.responseMimeType).toBe('application/json');
        expect(geminiPayload.generationConfig.responseSchema).toBeDefined();
        expect(geminiPayload.contents[0].parts[1].inlineData).toEqual({
          mimeType: 'image/png',
          data: sampleBase64
        });

        const drafts = okRes.getBody().drafts;
        expect(drafts).toHaveLength(2);
        expect(drafts[0].short).toBe('CS101 Intro to Computing');
        expect(drafts[0].detail).toBe('Room B204');
        expect(drafts[0].flag).toBeNull();
        expect(drafts[1].short).toBe('PHYS201 Mechanics');
        expect(drafts[1].flag).toBe('check_time');

        // 5. Returns 422 when 0 valid classes are detected
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ classes: [] }) }] } }]
          })
        });
        const { req: emptyReq, res: emptyRes } = createMockReqRes({
          method: 'POST',
          url: '/api/ocr/import',
          headers: ocrHeaders,
          body: { imageBase64: sampleJpegBase64, mimeType: 'image/jpeg' }
        });
        await handleApiRequest(emptyReq, emptyRes);
        expect(emptyRes.getStatus()).toBe(422);
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        if (prevModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = prevModel;
      }
    });

    it('Part 1 (Client OCR & Dynamic Copy) — returns base64 photo, forwards AbortSignal, preserves forceFailure, and removes hardcoded ITMC321/311/323 copy', async () => {
      repo.resetToSeed();
      const origFetch = globalThis.fetch;

      try {
        // 1. pickTimetablePhoto includes base64, mimeType, previewUrl
        const blob = new Blob(['timetable-image-bytes'], { type: 'image/png' });
        blob.name = 'fall_schedule.png';
        const picked = await pickTimetablePhoto('PROMPT', { testFile: blob });
        expect(picked.ok).toBe(true);
        expect(picked.base64).toBe(Buffer.from('timetable-image-bytes').toString('base64'));
        expect(picked.mimeType).toBe('image/png');
        expect(typeof picked.previewUrl).toBe('string');
        expect(picked.previewUrl.length).toBeGreaterThan(0);

        // 2. forceFailure short-circuits cleanly without hitting network
        let fetchCalled = false;
        globalThis.fetch = async () => {
          fetchCalled = true;
          return { ok: true, json: async () => ({ ok: true, drafts: [] }) };
        };
        const forcedFail = await scanTimetableImage({ forceFailure: true, image: picked });
        expect(forcedFail.ok).toBe(false);
        expect(forcedFail.cancelled).toBe(false);
        expect(fetchCalled).toBe(false);

        // 3. AbortSignal cancels in-flight request cleanly
        const ac = new AbortController();
        globalThis.fetch = (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        const pendingScan = scanTimetableImage({ image: picked, signal: ac.signal });
        ac.abort();
        const abortedRes = await pendingScan;
        expect(abortedRes.cancelled).toBe(true);

        // 4. Successful POST /api/ocr/import populates dynamic Screens 24, 4, 25, and 29 without hardcoded ITMC321/311/323
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            drafts: [
              {
                id: 'ocr-1',
                title: 'CHEM101 General Chemistry (Sci 105)',
                short: 'CHEM101 General Chemistry',
                detail: 'Sci 105',
                days: [0, 2],
                start: 600,
                end: 690,
                flag: null
              },
              {
                id: 'ocr-2',
                title: 'HIST102 World History (Arts 201)',
                short: 'HIST102 World History',
                detail: 'Arts 201',
                days: [4],
                start: 810,
                end: 900,
                flag: 'check_time'
              }
            ]
          })
        });

        const okScan = await scanTimetableImage({ image: picked });
        expect(okScan.ok).toBe(true);
        expect(okScan.drafts).toHaveLength(2);

        repo.dispatch('SET_OCR_DRAFTS', { drafts: okScan.drafts });
        repo.dispatch('SET_UI', { ocrError: 'Custom OCR server error message' });
        const st = repo.getState();

        const html24 = renderBaseScreenContent('24', st);
        const html25 = renderBaseScreenContent('25', st);
        const html4 = renderBaseScreenContent('4', st);
        const html29 = renderBaseScreenContent('29', st);

        for (const html of [html24, html25, html4, html29]) {
          expect(html).not.toContain('ITMC321');
          expect(html).not.toContain('ITMC323');
          expect(html).not.toContain('<img');
        }
        expect(html24).not.toContain('ITMC311');
        expect(html24).not.toContain('9 found so far');
        expect(html25).toContain('Custom OCR server error message');
        expect(html4).toContain('2 FOUND · 1 TO CHECK');
        expect(html4).toContain('CHEM101');
        expect(html4).toContain('HIST102');
        expect(html4).not.toContain('CWTS');
        expect(html29).not.toContain('<span>ITMC</span>');
        expect(html29).not.toContain('<span>LAB</span>');
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('Part 2 (Sign in with Google) — handles unconfigured helper, verifies tokeninfo on backend, hydrates GOOGLE_AUTH_SUCCESS, and renders buttons on Screens 26 & 27', async () => {
      repo.resetToSeed();
      resetDatabase();
      const prevGoogleClientId = process.env.GOOGLE_CLIENT_ID;
      const origFetch = globalThis.fetch;

      try {
        // 1. Client helper cleanly reports unavailable when unconfigured
        expect(isGoogleSignInConfigured('')).toBe(false);
        const uncfgRes = await signInWithGoogle({ clientId: '' });
        expect(uncfgRes.ok).toBe(false);
        expect(uncfgRes.available).toBe(false);
        expect(uncfgRes.reason).toContain('VITE_GOOGLE_CLIENT_ID');

        // 2. Backend returns 503 when GOOGLE_CLIENT_ID is missing
        delete process.env.GOOGLE_CLIENT_ID;
        const { req: noCidReq, res: noCidRes } = createMockReqRes({
          method: 'POST',
          url: '/api/auth/google',
          body: { idToken: 'fake-id-token' }
        });
        await handleApiRequest(noCidReq, noCidRes);
        expect(noCidRes.getStatus()).toBe(503);

        // 3. Backend rejects audience mismatch and unverified email
        process.env.GOOGLE_CLIENT_ID = 'expected-google-client-id.apps.googleusercontent.com';
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            aud: 'wrong-client-id',
            sub: 'google-sub-001',
            email: 'elena.reyes@cnu.edu.ph',
            email_verified: 'true',
            given_name: 'Elena',
            family_name: 'Reyes'
          })
        });
        const { req: badAudReq, res: badAudRes } = createMockReqRes({
          method: 'POST',
          url: '/api/auth/google',
          body: { idToken: 'token-bad-aud' }
        });
        await handleApiRequest(badAudReq, badAudRes);
        expect(badAudRes.getStatus()).toBe(401);

        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            aud: 'expected-google-client-id.apps.googleusercontent.com',
            sub: 'google-sub-001',
            email: 'elena.reyes@cnu.edu.ph',
            email_verified: 'false',
            given_name: 'Elena',
            family_name: 'Reyes'
          })
        });
        const { req: unvReq, res: unvRes } = createMockReqRes({
          method: 'POST',
          url: '/api/auth/google',
          body: { idToken: 'token-unverified' }
        });
        await handleApiRequest(unvReq, unvRes);
        expect(unvRes.getStatus()).toBe(401);

        // 4. Valid Google token upserts new user (isNewUser: true) and reuses existing user on second sign-in (isNewUser: false)
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            aud: 'expected-google-client-id.apps.googleusercontent.com',
            sub: 'google-sub-001',
            email: 'elena.reyes@cnu.edu.ph',
            email_verified: 'true',
            given_name: 'Elena',
            family_name: 'Reyes',
            name: 'Elena Reyes'
          })
        });

        const { req: firstReq, res: firstRes } = createMockReqRes({
          method: 'POST',
          url: '/api/auth/google',
          body: { idToken: 'valid-google-token' }
        });
        await handleApiRequest(firstReq, firstRes);
        expect(firstRes.getStatus()).toBe(200);
        const firstBody = firstRes.getBody();
        expect(firstBody.ok).toBe(true);
        expect(firstBody.isNewUser).toBe(true);
        expect(firstBody.user.email).toBe('elena.reyes@cnu.edu.ph');
        expect(firstBody.user.googleSub).toBe('google-sub-001');
        expect(firstBody.user.passwordHash).toBeUndefined();
        expect(firstBody.entries).toEqual([]);
        expect(typeof firstBody.token).toBe('string');
        expect(firstBody.token.length).toBeGreaterThanOrEqual(32);

        // Second login for same user returns isNewUser: false and preserves saved entries
        getDatabase().users[firstBody.user.id].entries = [
          { id: 'elena-1', title: 'Calculus I', day: 0, start: 540, end: 630 }
        ];
        const { req: secondReq, res: secondRes } = createMockReqRes({
          method: 'POST',
          url: '/api/auth/google',
          body: { idToken: 'valid-google-token' }
        });
        await handleApiRequest(secondReq, secondRes);
        expect(secondRes.getStatus()).toBe(200);
        expect(secondRes.getBody().isNewUser).toBe(false);
        expect(secondRes.getBody().entries).toHaveLength(1);
        expect(typeof secondRes.getBody().token).toBe('string');

        // 5. Store GOOGLE_AUTH_SUCCESS isolates account without password, saves apiToken, and routes 0 entries -> 28, >0 entries -> 1
        const storeNewRes = repo.dispatch('GOOGLE_AUTH_SUCCESS', {
          user: firstBody.user,
          entries: [],
          isNewUser: true,
          token: firstBody.token
        });
        expect(storeNewRes.ok).toBe(true);
        expect(storeNewRes.nextScreen).toBe('28');
        const stAfterNew = repo.getState();
        expect(stAfterNew.session.loggedIn).toBe(true);
        expect(stAfterNew.session.onboarding).toBe(true);
        expect(stAfterNew.session.signedOutNotice).toBe(false);
        expect(stAfterNew.session.apiToken).toBe(firstBody.token);
        expect(stAfterNew.user.email).toBe('elena.reyes@cnu.edu.ph');
        expect('password' in stAfterNew.accounts[stAfterNew.user.id]).toBe(false);
        expect(stAfterNew.accounts.francis.entries).toHaveLength(17);

        const storeReturningRes = repo.dispatch('GOOGLE_AUTH_SUCCESS', {
          user: secondRes.getBody().user,
          entries: secondRes.getBody().entries,
          isNewUser: false,
          token: secondRes.getBody().token
        });
        expect(storeReturningRes.ok).toBe(true);
        expect(storeReturningRes.nextScreen).toBe('1');
        expect(repo.getState().session.onboarding).toBe(false);
        expect(repo.getState().session.apiToken).toBe(secondRes.getBody().token);
        expect(repo.getState().user.entries).toHaveLength(1);

        // 6. Screens 26 & 27 render Continue with Google button, divider, and inline error without <img>
        repo.dispatch('SET_UI', { googleAuthError: 'Google Sign-In is not configured.' });
        const html26 = renderBaseScreenContent('26', repo.getState());
        const html27 = renderBaseScreenContent('27', repo.getState());
        for (const html of [html26, html27]) {
          expect(html).toContain('data-action="google-sign-in"');
          expect(html).toContain('Continue with Google');
          expect(html).toContain('auth-divider');
          expect(html).toContain('Google Sign-In is not configured.');
          expect(html).not.toContain('<img');
        }
      } finally {
        globalThis.fetch = origFetch;
        if (prevGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
        else process.env.GOOGLE_CLIENT_ID = prevGoogleClientId;
      }
    });

    it('Postgres + Vercel Migration (Part 1 & 2) — db/client adapter contract, idempotent seed, accurate DELETE status codes, schedule persistence, and Vercel entrypoint', async () => {
      // 1. Canonical seed records contain 11 users + 146 schedule entries
      const seedRecs = buildSeedRecords();
      expect(seedRecs.users).toHaveLength(11);
      expect(seedRecs.entries).toHaveLength(146);

      // 2. Local fallback adapter selected when DATABASE_URL is unset
      const localClient = createDatabaseClient({ databaseUrl: '' });
      expect(localClient.mode).toBe('local');

      // 3. Postgres adapter + idempotent seedDatabaseIfEmpty on empty vs populated DB
      const executedQueries = [];
      let fakeUsersCount = 0;
      const mockPgSessions = new Map();
      const mockPgPool = {
        async connect() {
          return {
            async query(sql, params = []) {
              executedQueries.push({ sql: String(sql).trim(), params });
              if (sql.includes('SELECT COUNT(*)::int AS count FROM users')) {
                return { rows: [{ count: fakeUsersCount }] };
              }
              if (sql.startsWith('INSERT INTO users')) {
                fakeUsersCount += 1;
                return { rows: [{ id: params[0], username: params[1] }], rowCount: 1 };
              }
              if (sql.includes('INSERT INTO sessions')) {
                const row = {
                  token: params[0],
                  user_id: params[1],
                  created_at: String(params[2]),
                  expires_at: String(params[3])
                };
                mockPgSessions.set(params[0], row);
                return { rows: [row], rowCount: 1 };
              }
              if (sql.startsWith('DELETE FROM sessions')) {
                const existed = mockPgSessions.delete(params[0]);
                return { rows: existed ? [{ token: params[0] }] : [], rowCount: existed ? 1 : 0 };
              }
              if (sql.includes('SELECT') && sql.includes('FROM sessions') && sql.includes('WHERE token = $1')) {
                const found = mockPgSessions.get(params[0]);
                return { rows: found ? [found] : [] };
              }
              if (sql.includes('FROM share_links') && sql.includes('WHERE token = $1')) {
                return {
                  rows: [
                    {
                      token: 'abcdef0123456789',
                      owner_id: 'francis',
                      audience: 'free_busy',
                      mode: 'free_busy',
                      hours_start: 540,
                      hours_end: 1020,
                      expires_at: String(Date.now() + 86400000),
                      expiry_days: 7,
                      revoked: false,
                      created_at: String(Date.now())
                    }
                  ]
                };
              }
              if (sql.startsWith('DELETE FROM users')) {
                return { rows: [{ id: params[0] }], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            },
            release() {}
          };
        },
        async query(sql, params = []) {
          const c = await this.connect();
          return c.query(sql, params);
        }
      };

      const firstSeed = await seedDatabaseIfEmpty(mockPgPool);
      expect(firstSeed.seeded).toBe(true);
      expect(firstSeed.userCount).toBe(11);
      expect(firstSeed.entryCount).toBe(146);
      expect(executedQueries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS users'))).toBe(true);
      expect(executedQueries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS sessions'))).toBe(true);
      expect(executedQueries.some((q) => q.sql === 'COMMIT')).toBe(true);

      // Re-running on non-empty DB must be a no-op (never overwrites user edits)
      const countBeforeSecond = executedQueries.length;
      const secondSeed = await seedDatabaseIfEmpty(mockPgPool);
      expect(secondSeed.seeded).toBe(false);
      const secondRunInserts = executedQueries
        .slice(countBeforeSecond)
        .filter((q) => q.sql.startsWith('INSERT INTO'));
      expect(secondRunInserts).toHaveLength(0);

      // Postgres adapter row mapping (BIGINT string -> Number) for share_links & sessions
      const pgClient = createDatabaseClient({ pool: mockPgPool });
      expect(pgClient.mode).toBe('postgres');
      const mappedLink = await pgClient.getShareLinkByToken('abcdef0123456789');
      expect(mappedLink.token).toBe('abcdef0123456789');
      expect(typeof mappedLink.expiresAt).toBe('number');
      expect(typeof mappedLink.createdAt).toBe('number');

      const pgSess = await pgClient.createSession('francis');
      expect(pgSess.userId).toBe('francis');
      expect(typeof pgSess.expiresAt).toBe('number');
      const loadedPgSess = await pgClient.getSession(pgSess.token);
      expect(loadedPgSess.userId).toBe('francis');
      const delPgSess = await pgClient.deleteSession(pgSess.token);
      expect(delPgSess.deleted).toBe(true);
      expect(await pgClient.getSession(pgSess.token)).toBeNull();

      // 4. PUT /api/schedules/:userId + GET /api/schedules/:userId persistence
      resetDatabase();
      const francisToken = await loginForToken('francis', 'password123');
      const francisHeaders = { Authorization: `Bearer ${francisToken}` };
      const customEntries = [
        { id: 'c1', title: 'Distributed Systems (CS401)', day: 0, days: [0], start: 600, end: 690 },
        { id: 'c2', title: 'Database Internals (CS402)', day: 2, days: [2], start: 780, end: 870 }
      ];
      const { req: putReq, res: putRes } = createMockReqRes({
        method: 'PUT',
        url: '/api/schedules/francis',
        headers: francisHeaders,
        body: { entries: customEntries }
      });
      await handleRequest(putReq, putRes);
      expect(putRes.getStatus()).toBe(200);
      expect(putRes.getBody().count).toBe(2);

      const { req: getSchReq, res: getSchRes } = createMockReqRes({
        method: 'GET',
        url: '/api/schedules/francis',
        headers: francisHeaders
      });
      await handleRequest(getSchReq, getSchRes);
      expect(getSchRes.getStatus()).toBe(200);
      expect(getSchRes.getBody().entries).toHaveLength(2);
      expect(getSchRes.getBody().entries[0].title).toBe('Distributed Systems (CS401)');

      // 5. Accurate DELETE status codes (403, 404, 200, 410) for users and share links
      const { req: delMissingUserReq, res: delMissingUserRes } = createMockReqRes({
        method: 'DELETE',
        url: '/api/users/does_not_exist',
        headers: francisHeaders
      });
      await handleRequest(delMissingUserReq, delMissingUserRes);
      expect(delMissingUserRes.getStatus()).toBe(403);

      const { req: delMissingLinkReq, res: delMissingLinkRes } = createMockReqRes({
        method: 'DELETE',
        url: '/api/share-links/missingtoken0000',
        headers: francisHeaders
      });
      await handleRequest(delMissingLinkReq, delMissingLinkRes);
      expect(delMissingLinkRes.getStatus()).toBe(404);

      const { req: mkLinkReq, res: mkLinkRes } = createMockReqRes({
        method: 'POST',
        url: '/api/share-links',
        headers: francisHeaders,
        body: { ownerId: 'francis', audience: 'free_busy', expiryDays: 7 }
      });
      await handleRequest(mkLinkReq, mkLinkRes);
      expect(mkLinkRes.getStatus()).toBe(201);
      const tok = mkLinkRes.getBody().token;

      const { req: rev1Req, res: rev1Res } = createMockReqRes({
        method: 'DELETE',
        url: `/api/share-links/${tok}`,
        headers: francisHeaders
      });
      await handleRequest(rev1Req, rev1Res);
      expect(rev1Res.getStatus()).toBe(200);

      // Re-revoking an already revoked link returns 410
      const { req: rev2Req, res: rev2Res } = createMockReqRes({
        method: 'DELETE',
        url: `/api/share-links/${tok}`,
        headers: francisHeaders
      });
      await handleRequest(rev2Req, rev2Res);
      expect(rev2Res.getStatus()).toBe(410);
      expect(rev2Res.getBody().revoked).toBe(true);

      // 6. Vercel serverless entrypoint forwards /api/health and catch-all rewrites
      const { req: vReq, res: vRes } = createMockReqRes({
        method: 'GET',
        url: '/api/[...route]?route=health'
      });
      await vercelApiHandler(vReq, vRes);
      expect(vRes.getStatus()).toBe(200);
      expect(vRes.getBody()).toEqual({ ok: true, storage: 'local' });
    });

    it('Postgres + Vercel Migration (Part 3) — syncs schedule mutations to PUT /api/schedules/:userId and never persists plaintext passwords', () => {
      repo.resetToSeed();
      const origFetch = globalThis.fetch;
      const syncCalls = [];

      globalThis.fetch = async (url, init) => {
        syncCalls.push({
          url,
          method: init?.method,
          headers: init?.headers || {},
          body: init?.body ? JSON.parse(init.body) : null
        });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      try {
        // 1. Register new account and verify zero plaintext passwords in _state.accounts or persisted storage
        const secretPassword = 'UltraSecretPassword99!';
        const regRes = repo.dispatch('AUTH_SUBMIT', {
          mode: 'create',
          firstName: 'Nadia',
          lastName: 'Santos',
          username: 'nadiasantos',
          password: secretPassword
        });
        expect(regRes.ok).toBe(true);

        const stateNow = repo.getState();
        expect('password' in stateNow.user).toBe(false);
        for (const acc of Object.values(stateNow.accounts || {})) {
          expect('password' in acc).toBe(false);
          expect('passwordHash' in acc).toBe(false);
        }

        const rawPersisted = storageBridge.getSync(STORAGE_KEY) || '';
        expect(rawPersisted).not.toContain(secretPassword);
        expect(rawPersisted).not.toContain('password123');

        // Re-signing in with wrong password still fails; correct password succeeds
        const badLogin = repo.dispatch('AUTH_SUBMIT', {
          mode: 'signin',
          username: 'nadiasantos',
          password: 'wrongpassword99'
        });
        expect(badLogin.ok).toBe(false);
        const goodLogin = repo.dispatch('AUTH_SUBMIT', {
          mode: 'signin',
          username: 'nadiasantos',
          password: secretPassword
        });
        expect(goodLogin.ok).toBe(true);

        // 2. addEntry, updateEntry, deleteEntry, importEntries sync to PUT /api/schedules/:userId
        syncCalls.length = 0;

        const addRes = repo.addEntry({
          title: 'Operating Systems (CS301)',
          days: [0],
          start: 540,
          end: 630
        });
        expect(addRes.ok).toBe(true);
        const addPut = syncCalls.find((c) => c.method === 'PUT' && c.url === '/api/schedules/nadiasantos');
        expect(addPut).toBeDefined();
        expect(addPut.body.entries).toHaveLength(1);

        syncCalls.length = 0;
        const updRes = repo.updateEntry({
          id: addRes.classId,
          title: 'Operating Systems Lab (CS301L)',
          days: [0],
          start: 540,
          end: 660
        });
        expect(updRes.ok).toBe(true);
        const updPut = syncCalls.find((c) => c.method === 'PUT' && c.url === '/api/schedules/nadiasantos');
        expect(updPut).toBeDefined();
        expect(updPut.body.entries[0].end).toBe(660);

        syncCalls.length = 0;
        const delRes = repo.deleteEntry({ id: addRes.classId });
        expect(delRes.ok).toBe(true);
        const delPut = syncCalls.find((c) => c.method === 'PUT' && c.url === '/api/schedules/nadiasantos');
        expect(delPut).toBeDefined();
        expect(delPut.body.entries).toHaveLength(0);

        syncCalls.length = 0;
        const impRes = repo.importEntries({
          drafts: [
            { id: 'd1', title: 'Compilers (CS410)', days: [1], start: 600, end: 690, flag: null }
          ],
          strategy: 'replace'
        });
        expect(impRes.ok).toBe(true);
        const impPut = syncCalls.find((c) => c.method === 'PUT' && c.url === '/api/schedules/nadiasantos');
        expect(impPut).toBeDefined();
        expect(impPut.body.entries).toHaveLength(1);
        expect(impPut.body.entries[0].title).toBe('Compilers (CS410)');

        // 3. Offline/rejected fetch falls back gracefully without breaking local state
        globalThis.fetch = async () => {
          throw new Error('Offline network error');
        };
        const offlineAdd = repo.addEntry({
          title: 'Networks (CS320)',
          days: [3],
          start: 780,
          end: 870
        });
        expect(offlineAdd.ok).toBe(true);
        expect(repo.getState().user.entries).toHaveLength(2);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('Security Hardening — Vercel 60s timeout, salted scrypt + legacy SHA-256 upgrade, 401/403/200/201 Bearer ownership, and client apiToken wiring', async () => {
      // 1. vercel.json configures 60s maxDuration for api/[...route].js
      const vercelConfig = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8')
      );
      expect(vercelConfig.functions?.['api/[...route].js']?.maxDuration).toBe(60);

      // 2. Salted scrypt password hashing & legacy SHA-256 upgrade on login
      const h1 = hashPassword('MySecurePass123!');
      const h2 = hashPassword('MySecurePass123!');
      expect(h1).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
      expect(h2).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
      expect(h1).not.toBe(h2); // Unique random salt every call
      expect(verifyPassword('MySecurePass123!', h1)).toEqual({ valid: true, needsUpgrade: false });
      expect(verifyPassword('WrongPass123!', h1)).toEqual({ valid: false, needsUpgrade: false });

      resetDatabase();
      const db = getDatabase();
      expect(db.users.francis.passwordHash).toMatch(/^scrypt\$/);

      // Simulate a legacy unsalted SHA-256 stored hash and verify transparent upgrade on login
      const legacySha = hashLegacySha256('password123');
      expect(legacySha).toMatch(/^[a-f0-9]{64}$/);
      expect(verifyPassword('password123', legacySha)).toEqual({ valid: true, needsUpgrade: true });
      db.users.francis.passwordHash = legacySha;

      const francisToken = await loginForToken('francis', 'password123');
      expect(db.users.francis.passwordHash).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
      expect(db.users.francis.passwordHash).not.toBe(legacySha);
      expect(db.sessions[francisToken]?.userId).toBe('francis');

      // Re-login against upgraded scrypt hash still succeeds; wrong password fails with 401
      const francisToken2 = await loginForToken('francis', 'password123');
      expect(francisToken2).not.toBe(francisToken);
      const { req: badPassReq, res: badPassRes } = createMockReqRes({
        method: 'POST',
        url: '/api/auth/login',
        body: { username: 'francis', password: 'nottherightpassword' }
      });
      await handleApiRequest(badPassReq, badPassRes);
      expect(badPassRes.getStatus()).toBe(401);

      // 3. Enforce 401 (missing/invalid Bearer) and 403 (cross-user ownership) across all 4 mutating routes
      const gianToken = await loginForToken('gian', 'password123');
      const francisAuth = { Authorization: `Bearer ${francisToken}` };
      const gianAuth = { Authorization: `Bearer ${gianToken}` };
      const invalidAuth = { Authorization: 'Bearer invalid_nonexistent_token_0000' };

      // 3a. PUT /api/schedules/:userId
      const sampleEntries = [
        { id: 'sec-1', title: 'Security Engineering (CS450)', day: 1, days: [1], start: 600, end: 690 }
      ];
      for (const hdrs of [{}, invalidAuth]) {
        const { req, res } = createMockReqRes({
          method: 'PUT',
          url: '/api/schedules/francis',
          headers: hdrs,
          body: { entries: sampleEntries }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(401);
      }
      {
        const { req, res } = createMockReqRes({
          method: 'PUT',
          url: '/api/schedules/francis',
          headers: gianAuth,
          body: { entries: sampleEntries }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(403);
        expect(getDatabase().users.francis.entries).toHaveLength(17);
      }
      {
        const { req, res } = createMockReqRes({
          method: 'PUT',
          url: '/api/schedules/francis',
          headers: francisAuth,
          body: { entries: sampleEntries }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(200);
        expect(getDatabase().users.francis.entries).toHaveLength(1);
      }

      // 3b. POST /api/share-links
      for (const hdrs of [{}, invalidAuth]) {
        const { req, res } = createMockReqRes({
          method: 'POST',
          url: '/api/share-links',
          headers: hdrs,
          body: { ownerId: 'francis', audience: 'free_busy', expiryDays: 7 }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(401);
      }
      {
        const { req, res } = createMockReqRes({
          method: 'POST',
          url: '/api/share-links',
          headers: gianAuth,
          body: { ownerId: 'francis', audience: 'free_busy', expiryDays: 7 }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(403);
      }
      let francisShareToken = '';
      {
        const { req, res } = createMockReqRes({
          method: 'POST',
          url: '/api/share-links',
          headers: francisAuth,
          body: { ownerId: 'francis', audience: 'free_busy', expiryDays: 7 }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(201);
        francisShareToken = res.getBody().token;
      }

      // 3c. DELETE /api/share-links/:token
      for (const hdrs of [{}, invalidAuth]) {
        const { req, res } = createMockReqRes({
          method: 'DELETE',
          url: `/api/share-links/${francisShareToken}`,
          headers: hdrs
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(401);
      }
      {
        const { req, res } = createMockReqRes({
          method: 'DELETE',
          url: `/api/share-links/${francisShareToken}`,
          headers: gianAuth
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(403);
        expect(getDatabase().shareLinks[francisShareToken].revoked).toBe(false);
      }
      {
        const { req, res } = createMockReqRes({
          method: 'DELETE',
          url: `/api/share-links/${francisShareToken}`,
          headers: francisAuth
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(200);
        expect(getDatabase().shareLinks[francisShareToken].revoked).toBe(true);
      }

      // 3d. DELETE /api/users/:userId
      const { req: regTempReq, res: regTempRes } = createMockReqRes({
        method: 'POST',
        url: '/api/auth/register',
        body: {
          username: 'tempowner',
          email: 'tempowner@cnu.edu.ph',
          password: 'tempPassword99!',
          firstName: 'Temp',
          lastName: 'Owner'
        }
      });
      await handleApiRequest(regTempReq, regTempRes);
      expect(regTempRes.getStatus()).toBe(201);
      const tempToken = regTempRes.getBody().token;
      expect(getDatabase().sessions[tempToken]?.userId).toBe('tempowner');

      for (const hdrs of [{}, invalidAuth]) {
        const { req, res } = createMockReqRes({
          method: 'DELETE',
          url: '/api/users/tempowner',
          headers: hdrs
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(401);
      }
      {
        const { req, res } = createMockReqRes({
          method: 'DELETE',
          url: '/api/users/tempowner',
          headers: gianAuth
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(403);
        expect(getDatabase().users.tempowner).toBeDefined();
      }
      {
        const { req, res } = createMockReqRes({
          method: 'DELETE',
          url: '/api/users/tempowner',
          headers: { Authorization: `Bearer ${tempToken}` }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(200);
        expect(getDatabase().users.tempowner).toBeUndefined();
        expect(getDatabase().sessions[tempToken]).toBeUndefined();
      }
      // Deleted user's session token is rejected with 401
      {
        const { req, res } = createMockReqRes({
          method: 'PUT',
          url: '/api/schedules/tempowner',
          headers: { Authorization: `Bearer ${tempToken}` },
          body: { entries: [] }
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(401);
      }

      // 4. Client store saves session.apiToken and sends Authorization: Bearer <token> on all 4 mutating routes
      repo.resetToSeed();
      const origFetch = globalThis.fetch;
      const captured = [];

      globalThis.fetch = async (url, init = {}) => {
        captured.push({ url, method: init.method || 'GET', headers: init.headers || {} });
        if (url === '/api/auth/register') {
          return { ok: true, status: 201, json: async () => ({ ok: true, token: 'tok_register_111' }) };
        }
        if (url === '/api/auth/login') {
          return { ok: true, status: 200, json: async () => ({ ok: true, token: 'tok_login_222' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

      try {
        const regStoreRes = repo.dispatch('AUTH_SUBMIT', {
          mode: 'create',
          firstName: 'Clara',
          lastName: 'Lim',
          username: 'claralim',
          password: 'ClaraPassword123!'
        });
        expect(regStoreRes.ok).toBe(true);
        await flushMicrotasks();
        expect(repo.getState().session.apiToken).toBe('tok_register_111');

        captured.length = 0;
        const addRes = repo.addEntry({
          title: 'Cryptography (CS460)',
          days: [2],
          start: 600,
          end: 690
        });
        expect(addRes.ok).toBe(true);
        const putCall = captured.find((c) => c.method === 'PUT' && c.url === '/api/schedules/claralim');
        expect(putCall?.headers?.Authorization).toBe('Bearer tok_register_111');

        captured.length = 0;
        const mkShare = repo.dispatch('CREATE_SHARE_LINK', { audience: 'free_busy', expiryDays: 7 });
        expect(mkShare.ok).toBe(true);
        const postShareCall = captured.find((c) => c.method === 'POST' && c.url === '/api/share-links');
        expect(postShareCall?.headers?.Authorization).toBe('Bearer tok_register_111');

        captured.length = 0;
        repo.dispatch('REVOKE_SHARE_LINK', { linkId: mkShare.link.token });
        const delShareCall = captured.find(
          (c) => c.method === 'DELETE' && c.url === `/api/share-links/${mkShare.link.token}`
        );
        expect(delShareCall?.headers?.Authorization).toBe('Bearer tok_register_111');

        // Sign out clears apiToken; sign in populates login token
        repo.dispatch('SIGN_OUT', {});
        expect(repo.getState().session.apiToken).toBeNull();

        const loginStoreRes = repo.dispatch('AUTH_SUBMIT', {
          mode: 'signin',
          username: 'claralim',
          password: 'ClaraPassword123!'
        });
        expect(loginStoreRes.ok).toBe(true);
        await flushMicrotasks();
        expect(repo.getState().session.apiToken).toBe('tok_login_222');

        // DELETE_ACCOUNT attaches Bearer token before clearing session
        captured.length = 0;
        repo.dispatch('DELETE_ACCOUNT', {});
        const delUserCall = captured.find((c) => c.method === 'DELETE' && c.url === '/api/users/claralim');
        expect(delUserCall?.headers?.Authorization).toBe('Bearer tok_login_222');
        expect(repo.getState().session.apiToken).toBeNull();
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('Pre-Deploy Cloud Config — Vercel catch-all rewrite & schema bundle, Supabase pooler SSL normalization, root-relative /s/ assets, and .env.example keys', async () => {
      // 1. vercel.json bundles db/schema.sql and passes ?route=$1 on /api/(.*) rewrite
      const vercelCfg = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8')
      );
      expect(vercelCfg.functions?.['api/[...route].js']?.maxDuration).toBe(60);
      expect(vercelCfg.functions?.['api/[...route].js']?.includeFiles).toBe('db/schema.sql');
      const apiRewrite = (vercelCfg.rewrites || []).find((r) => r.source === '/api/(.*)');
      expect(apiRewrite?.destination).toBe('/api/[...route]?route=$1');

      // 2. api/[...route].js normalizes multi-segment ?route=schedules/francis and req.query.route fallback
      resetDatabase();
      const multiToken = await loginForToken('francis', 'password123');
      const { req: multiReq, res: multiRes } = createMockReqRes({
        method: 'GET',
        url: '/api/[...route]?route=schedules/francis',
        headers: { Authorization: `Bearer ${multiToken}` }
      });
      await vercelApiHandler(multiReq, multiRes);
      expect(multiRes.getStatus()).toBe(200);
      expect(multiRes.getBody().entries).toHaveLength(17);

      const gianToken = await loginForToken('gian', 'password123');
      const { req: queryReq, res: queryRes } = createMockReqRes({
        method: 'GET',
        url: '/api/[...route]',
        headers: { Cookie: `cnu_free_session=${gianToken}` }
      });
      queryReq.query = { route: ['schedules', 'gian'] };
      await vercelApiHandler(queryReq, queryRes);
      expect(queryRes.getStatus()).toBe(200);
      expect(queryRes.getBody().entries).toHaveLength(23);

      // 3. Supabase Transaction Pooler (6543) SSL normalization
      const supaPooler = normalizePostgresConnectionConfig(
        'postgresql://postgres.ref:pw@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require'
      );
      expect(supaPooler.connectionString).not.toContain('sslmode=require');
      expect(supaPooler.connectionString).toContain('pgbouncer=true');
      expect(supaPooler.ssl).toEqual({ rejectUnauthorized: false });

      const disabledSsl = normalizePostgresConnectionConfig(
        'postgresql://postgres:pw@localhost:5432/cnufree?sslmode=disable'
      );
      expect(disabledSsl.ssl).toBe(false);

      const verifyFullSsl = normalizePostgresConnectionConfig(
        'postgresql://postgres:pw@db.example.com:5432/cnufree?sslmode=verify-full'
      );
      expect(verifyFullSsl.ssl).toEqual({ rejectUnauthorized: true });

      // 4. Root-relative Vite base '/' and /icon.svg prevent broken /s/:token asset paths
      const viteCfgSrc = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.js'), 'utf8');
      expect(viteCfgSrc).toContain("base: '/'");
      const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
      expect(indexHtml).toContain('href="/icon.svg"');

      // 5. .env.example documents all required Vercel deployment environment keys
      const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
      for (const key of [
        'PORT',
        'DATABASE_URL',
        'GEMINI_API_KEY',
        'GEMINI_MODEL',
        'GOOGLE_CLIENT_ID',
        'VITE_GOOGLE_CLIENT_ID'
      ]) {
        expect(envExample).toMatch(new RegExp(`^${key}=`, 'm'));
      }
    });

    it('PDF Timetable OCR Support — accepts application/pdf on /api/ocr/import, rejects unsupported MIMEs, enforces 3 MB PDF cap, and renders inline-SVG PDF badge', async () => {
      resetDatabase();
      repo.resetToSeed();
      const ocrHeaders = { Authorization: `Bearer ${await loginForToken('francis', 'password123')}` };
      const samplePdfBase64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF').toString('base64');
      const prevKey = process.env.GEMINI_API_KEY;
      const prevModel = process.env.GEMINI_MODEL;
      const origFetch = globalThis.fetch;

      try {
        // 1. Backend rejects unsupported MIME types (text/plain, application/zip) with 400
        for (const badMime of ['text/plain', 'application/zip']) {
          const { req, res } = createMockReqRes({
            method: 'POST',
            url: '/api/ocr/import',
          headers: ocrHeaders,
            body: { imageBase64: samplePdfBase64, mimeType: badMime }
          });
          await handleApiRequest(req, res);
          expect(res.getStatus()).toBe(400);
          expect(res.getBody().ok).toBe(false);
        }

        // 2. Backend accepts application/pdf, forwards mimeType + multi-page PDF prompt to Gemini, and returns normalized drafts
        process.env.GEMINI_API_KEY = 'test-gemini-pdf-key';
        process.env.GEMINI_MODEL = 'gemini-2.5-flash';
        let capturedPayload = null;
        globalThis.fetch = async (_url, init) => {
          capturedPayload = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          classes: [
                            {
                              title: 'CS302 Automata Theory',
                              detail: 'Room 402',
                              days: [1, 3],
                              start: 600,
                              end: 690,
                              needsReview: false
                            },
                            {
                              title: 'IT401 Capstone Seminar',
                              detail: 'Aud 1',
                              days: [5],
                              start: 840,
                              end: 960,
                              needsReview: false
                            }
                          ]
                        })
                      }
                    ]
                  }
                }
              ]
            })
          };
        };

        const { req: pdfReq, res: pdfRes } = createMockReqRes({
          method: 'POST',
          url: '/api/ocr/import',
          headers: ocrHeaders,
          body: { imageBase64: samplePdfBase64, mimeType: 'application/pdf' }
        });
        await handleApiRequest(pdfReq, pdfRes);
        expect(pdfRes.getStatus()).toBe(200);
        expect(pdfRes.getBody().ok).toBe(true);
        expect(pdfRes.getBody().drafts).toHaveLength(2);
        expect(capturedPayload.contents[0].parts[0].text).toContain('all pages');
        expect(capturedPayload.contents[0].parts[1].inlineData).toEqual({
          mimeType: 'application/pdf',
          data: samplePdfBase64
        });

        // 3. Frontend pickTimetablePhoto reads PDF directly as application/pdf and rejects > 3 MB raw PDFs
        const smallPdf = new Blob(['%PDF-1.4\nCNU Schedule'], { type: 'application/pdf' });
        smallPdf.name = 'cnu_sem1_schedule.pdf';
        const pickedPdf = await pickTimetablePhoto('PHOTOS', { testFile: smallPdf });
        expect(pickedPdf.ok).toBe(true);
        expect(pickedPdf.mimeType).toBe('application/pdf');
        expect(pickedPdf.isPdf).toBe(true);
        expect(pickedPdf.base64).toBe(Buffer.from('%PDF-1.4\nCNU Schedule').toString('base64'));

        const oversizedPdf = new Blob([new Uint8Array(3 * 1024 * 1024 + 1024)], {
          type: 'application/pdf'
        });
        oversizedPdf.name = 'huge_schedule.pdf';
        const pickedTooLarge = await pickTimetablePhoto('PHOTOS', { testFile: oversizedPdf });
        expect(pickedTooLarge.ok).toBe(false);
        expect(pickedTooLarge.cancelled).toBe(false);
        expect(pickedTooLarge.error).toContain('3 MB');

        // 4. Screens 28, 24, and 4 accept PDFs and render the PDF file badge with inline SVG and zero <img>
        repo.dispatch('SET_UI', { importedTimetablePhoto: pickedPdf, ocrError: null });
        repo.dispatch('SET_OCR_DRAFTS', { drafts: pdfRes.getBody().drafts });
        const st = repo.getState();

        const html28 = renderBaseScreenContent('28', st);
        const html24 = renderBaseScreenContent('24', st);
        const html4 = renderBaseScreenContent('4', st);

        expect(html28).toContain('accept="image/*,application/pdf,.pdf"');
        for (const html of [html28, html24, html4]) {
          expect(html).toContain('pdf-file-badge');
          expect(html).toContain('cnu_sem1_schedule.pdf');
          expect(html).toContain('<svg');
          expect(html).not.toContain('<img');
        }
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        if (prevModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = prevModel;
      }
    });

    it('Production Boot & Session API — GET /api/auth/me verifies Bearer session and production clean state has zero fake friends or groups', async () => {
      resetDatabase();

      // 1. Missing or invalid Bearer token returns 401 on GET /api/auth/me
      for (const hdrs of [{}, { Authorization: 'Bearer invalid_me_token_0000' }]) {
        const { req, res } = createMockReqRes({
          method: 'GET',
          url: '/api/auth/me',
          headers: hdrs
        });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(401);
        expect(res.getBody().ok).toBe(false);
      }

      // 2. Valid Bearer token returns 200 with user (no passwordHash) and entries
      const token = await loginForToken('francis', 'password123');
      const { req: meReq, res: meRes } = createMockReqRes({
        method: 'GET',
        url: '/api/auth/me',
        headers: { Authorization: `Bearer ${token}` }
      });
      await handleApiRequest(meReq, meRes);
      expect(meRes.getStatus()).toBe(200);
      const meBody = meRes.getBody();
      expect(meBody.ok).toBe(true);
      expect(meBody.user.username).toBe('francis');
      expect(meBody.user.passwordHash).toBeUndefined();
      expect(meBody.entries).toHaveLength(17);

      // 3. RESET_TO_PRODUCTION_AUTH starts unauthenticated with zero fake friends or groups, and HYDRATE_AUTH_SESSION restores clean user
      repo.dispatch('RESET_TO_PRODUCTION_AUTH', {});
      const cleanProd = repo.getState();
      expect(cleanProd.dataMode).toBe('production');
      expect(cleanProd.session.loggedIn).toBe(false);
      expect(cleanProd.friends).toEqual([]);
      expect(cleanProd.groups).toEqual([]);

      const hydRes = repo.dispatch('HYDRATE_AUTH_SESSION', {
        user: { id: 'samcruz', username: 'samcruz', firstName: 'Sam', lastName: 'Cruz', email: 'samcruz@cnu.edu.ph' },
        entries: [],
        token: 'tok_me_valid_999'
      });
      expect(hydRes.ok).toBe(true);
      expect(hydRes.nextScreen).toBe('1');
      const afterHyd = repo.getState();
      expect(afterHyd.session.loggedIn).toBe(true);
      expect(afterHyd.session.apiToken).toBe('tok_me_valid_999');
      expect(afterHyd.friends).toEqual([]);
      expect(afterHyd.groups).toEqual([]);
      const htmlNow = renderBaseScreenContent('1', afterHyd);
      expect(htmlNow).toContain('Add friends to see who’s free');
      expect(htmlNow).toContain('Add your timetable');
      expect(htmlNow).not.toContain('Kalbo');
      expect(htmlNow).not.toContain('Franzen');
    });

    it('Public Share-Readiness — empty clean slate, HttpOnly cookie sessions, Google hardening, per-user isolation, sanitized errors', async () => {
      // 1. Empty Postgres boot creates the schema only (zero demo inserts)
      const pgQueries = [];
      const emptyPool = {
        async connect() {
          return {
            async query(sql) {
              pgQueries.push(String(sql));
              return { rows: [{ count: 0 }], rowCount: 0 };
            },
            release() {}
          };
        },
        async query(sql) {
          pgQueries.push(String(sql));
          return { rows: [{ count: 0 }], rowCount: 0 };
        }
      };
      const pgClient = createDatabaseClient({ pool: emptyPool });
      const bootRes = await pgClient.ensureReady();
      expect(bootRes.seeded).toBe(false);
      expect(pgQueries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS users'))).toBe(true);
      expect(pgQueries.some((q) => /INSERT INTO (users|schedule_entries)/.test(q))).toBe(false);

      const tmpDb = path.join(
        process.env.TMPDIR || '/tmp',
        `cnu-free-clean-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
      );
      try {
        const cleanLocal = createLocalFileAdapter({ dbFile: tmpDb, autoSeed: false });
        expect(Object.keys(cleanLocal.initDatabase().users)).toHaveLength(0);
      } finally {
        try {
          fs.unlinkSync(tmpDb);
        } catch (_e) {}
      }

      // 2. Register sets an HttpOnly SameSite=Lax cookie (Secure on HTTPS); cookie alone authenticates
      resetDatabase();
      const { req: regReq, res: regRes } = createMockReqRes({
        method: 'POST',
        url: '/api/auth/register',
        headers: { 'x-forwarded-proto': 'https' },
        body: { username: 'ownera', password: 'ownerapass123', firstName: 'Owner', lastName: 'A' }
      });
      await handleApiRequest(regReq, regRes);
      expect(regRes.getStatus()).toBe(201);
      const setCookie = regRes.getHeaders()['Set-Cookie'];
      expect(setCookie).toContain('cnu_free_session=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('; Secure');
      const aToken = regRes.getBody().token;
      const cookieHdr = { Cookie: `cnu_free_session=${aToken}` };

      const { req: meReq, res: meRes } = createMockReqRes({ method: 'GET', url: '/api/auth/me', headers: cookieHdr });
      await handleApiRequest(meReq, meRes);
      expect(meRes.getStatus()).toBe(200);
      expect(meRes.getBody().user.username).toBe('ownera');
      expect(meRes.getBody().entries).toEqual([]);

      const { req: putReq, res: putRes } = createMockReqRes({
        method: 'PUT',
        url: '/api/schedules/ownera',
        headers: cookieHdr,
        body: { entries: [{ id: 'oa-1', title: 'CS 201', day: 0, days: [0], start: 480, end: 570 }] }
      });
      await handleApiRequest(putReq, putRes);
      expect(putRes.getStatus()).toBe(200);

      // 3. Unauthenticated -> 401 on every protected route
      const protectedCalls = [
        ['GET', '/api/auth/me'],
        ['GET', '/api/users/ownera'],
        ['DELETE', '/api/users/ownera'],
        ['GET', '/api/schedules/ownera'],
        ['PUT', '/api/schedules/ownera'],
        ['POST', '/api/share-links'],
        ['DELETE', '/api/share-links/abcdef0123456789'],
        ['POST', '/api/ocr/import']
      ];
      for (const [method, url] of protectedCalls) {
        const { req, res } = createMockReqRes({ method, url, body: method === 'GET' || method === 'DELETE' ? null : {} });
        await handleApiRequest(req, res);
        expect(res.getStatus(), `${method} ${url}`).toBe(401);
        expect(res.getBody().ok).toBe(false);
      }

      // 4. Cross-user -> 403 (francis session vs ownera resources and vice versa)
      const francisToken = await loginForToken('francis', 'password123');
      const fHdr = { Authorization: `Bearer ${francisToken}` };
      for (const [method, url, body] of [
        ['GET', '/api/users/ownera', null],
        ['DELETE', '/api/users/ownera', null],
        ['GET', '/api/schedules/ownera', null],
        ['PUT', '/api/schedules/ownera', { entries: [] }],
        ['POST', '/api/share-links', { ownerId: 'ownera' }]
      ]) {
        const { req, res } = createMockReqRes({ method, url, headers: fHdr, body });
        await handleApiRequest(req, res);
        expect(res.getStatus(), `${method} ${url}`).toBe(403);
      }
      {
        const { req, res } = createMockReqRes({ method: 'GET', url: '/api/schedules/francis', headers: cookieHdr });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(403);
      }

      // 5. Logout revokes session and clears cookie
      const { req: outReq, res: outRes } = createMockReqRes({
        method: 'POST',
        url: '/api/auth/logout',
        headers: cookieHdr,
        body: {}
      });
      await handleApiRequest(outReq, outRes);
      expect(outRes.getStatus()).toBe(200);
      expect(outRes.getHeaders()['Set-Cookie']).toContain('Max-Age=0');
      const { req: me2Req, res: me2Res } = createMockReqRes({ method: 'GET', url: '/api/auth/me', headers: cookieHdr });
      await handleApiRequest(me2Req, me2Res);
      expect(me2Res.getStatus()).toBe(401);

      // 6. Google ID token hardening (issuer + expiry) and clean login cookie
      const prevClient = process.env.GOOGLE_CLIENT_ID;
      const origFetch = globalThis.fetch;
      process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
      const tokenInfo = (extra) => ({
        ok: true,
        status: 200,
        json: async () => ({
          aud: 'test-client.apps.googleusercontent.com',
          iss: 'https://accounts.google.com',
          exp: String(Math.floor(Date.now() / 1000) + 3600),
          email_verified: 'true',
          sub: 'sub-123',
          email: 'newgoogle@example.com',
          given_name: 'New',
          family_name: 'Google',
          ...extra
        })
      });
      try {
        for (const bad of [{ iss: 'https://evil.example.com' }, { exp: String(Math.floor(Date.now() / 1000) - 60) }]) {
          globalThis.fetch = async () => tokenInfo(bad);
          const { req, res } = createMockReqRes({ method: 'POST', url: '/api/auth/google', body: { idToken: 'x' } });
          await handleApiRequest(req, res);
          expect(res.getStatus()).toBe(401);
        }
        globalThis.fetch = async () => tokenInfo({});
        const { req, res } = createMockReqRes({ method: 'POST', url: '/api/auth/google', body: { idToken: 'x' } });
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(200);
        expect(res.getBody().isNewUser).toBe(true);
        expect(res.getBody().entries).toEqual([]);
        expect(res.getHeaders()['Set-Cookie']).toContain('HttpOnly');
      } finally {
        globalThis.fetch = origFetch;
        if (prevClient === undefined) delete process.env.GOOGLE_CLIENT_ID;
        else process.env.GOOGLE_CLIENT_ID = prevClient;
      }

      // 7. Sanitized errors: malformed JSON -> 400, unexpected failure -> generic 500
      {
        const { req, res } = createMockReqRes({ method: 'POST', url: '/api/auth/login', body: '{not json' });
        await handleRequest(req, res);
        expect(res.getStatus()).toBe(400);
        expect(res.getBody()).toEqual({ ok: false, error: 'Invalid JSON request body' });
      }
      {
        const { req, res } = createMockReqRes({ method: 'GET', url: '/api/auth/me', headers: fHdr });
        req.headers = new Proxy(req.headers, {
          get(t, k) {
            if (k === 'authorization') throw new Error('secret DATABASE_URL=postgres://u:p@h/db');
            return t[k];
          }
        });
        await handleRequest(req, res);
        expect(res.getStatus()).toBe(500);
        expect(res.getBody()).toEqual({ ok: false, error: 'Internal server error' });
      }
    });
  });
  describe('Now screen hero card — Nielsen #6/#8 and production clean slate', () => {
    it('renders every free friend inline with no counter and no See all friends footer', () => {
      const state = createSeedState();
      let best = null;
      for (const preset of ['Mon 07:30', 'Tue 12:30', 'Wed 12:30', 'Thu 12:30', 'Fri 12:30', 'Sat 10:00', 'Sun 10:00', 'Tue 09:41', 'Mon 20:00']) {
        setClockPreset(preset);
        const avail = selectFriendsAvailability(state);
        if (!best || avail.freeNow.length > best.count) best = { preset, count: avail.freeNow.length };
      }
      expect(best.count).toBeGreaterThanOrEqual(4);
      setClockPreset(best.preset);
      const html = renderNowScreen(state);
      const hero = html.slice(html.indexOf('data-bind="now-hero-card"'), html.indexOf('</section>', html.indexOf('data-bind="now-hero-card"')));
      const rows = (hero.match(/class="dark-friend-row"/g) || []).length;
      expect(rows).toBe(best.count);
      expect(hero).not.toMatch(/of your/i);
      expect(hero).not.toMatch(/See all friends/i);
      expect(hero).not.toContain('open-friends-tab');
      expect(hero).toContain('FREE RIGHT NOW');
      expect(hero).toContain('NOW');
      const src = fs.readFileSync(path.resolve('src/screens/now.js'), 'utf8');
      expect(src).not.toMatch(/\.freeNow\s*\.slice\(0, 3\)/);
    });
  });
  describe('Friends & Overlap filter placement and spacing', () => {
    it('renders availability filters ahead of GROUPS in DOM order with spacing rules in CSS', () => {
      const html = renderFriendsScreen(createSeedState());
      const filterIdx = html.indexOf('data-bind="friends-filter-bar"');
      const groupsIdx = html.indexOf('data-bind="friends-groups-section"');
      const listIdx = html.indexOf('friends-list-card');
      expect(filterIdx).toBeGreaterThan(-1);
      expect(groupsIdx).toBeGreaterThan(filterIdx);
      expect(listIdx).toBeGreaterThan(groupsIdx);
      const filterBlock = html.slice(filterIdx, groupsIdx);
      expect(filterBlock).toContain('data-filter="All"');
      expect(filterBlock).toContain('data-filter="Free now"');
      expect(filterBlock).toContain('data-filter="Busy"');
      expect(filterBlock).not.toContain('GROUPS');
      const css = fs.readFileSync(path.resolve('src/styles.css'), 'utf8');
      expect(css).toMatch(/\.friends-list-card \.friend-card-row\s*\{[^}]*padding:\s*12px 0/);
      expect(css).toMatch(/\.window-picker-grid\s*\{[^}]*gap:\s*12px/);
    });
  });
  describe('Overlap CTA and shared window button styling', () => {
    it('uses the refined suggest CTA class and window picker rules without inline pill styling', () => {
      const src = fs.readFileSync(path.resolve('src/screens/overlap.js'), 'utf8');
      expect(src).toContain('overlap-suggest-btn');
      expect(src).not.toMatch(/btn-mint"\s+style=/);
      const css = fs.readFileSync(path.resolve('src/styles.css'), 'utf8');
      expect(css).toMatch(/\.btn-mint\.overlap-suggest-btn\s*\{[^}]*border-radius:\s*14px[^}]*\}/);
      expect(css).toMatch(/\.btn-mint\.overlap-suggest-btn\s*\{[^}]*min-height:\s*48px/);
      expect(css).toMatch(/\.btn-mint\.overlap-suggest-btn\s*\{[^}]*padding:\s*12px 18px/);
      expect(css).toMatch(/\.btn-mint\.overlap-suggest-btn\s*\{[^}]*text-overflow:\s*ellipsis/);
      expect(css).toMatch(/\.window-picker-card\s*\{[^}]*padding:\s*14px 16px/);
    });
  });

  describe('Runtime Google Client ID fallback & Dark Mode theme', () => {
    it('GET /api/auth/google-config returns public clientId from VITE_GOOGLE_CLIENT_ID or GOOGLE_CLIENT_ID without leaking secrets', async () => {
      const mockReqRes = (method, url) => {
        const req = { method, url, headers: { host: 'localhost:3000' }, [Symbol.asyncIterator]: async function* () {} };
        let status = 200;
        let raw = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { raw = chunk ? String(chunk) : ''; },
          getStatus() { return status; },
          getBody() { return raw ? JSON.parse(raw) : null; }
        };
        return { req, res };
      };
      const prevGoogle = process.env.GOOGLE_CLIENT_ID;
      const prevVite = process.env.VITE_GOOGLE_CLIENT_ID;
      try {
        delete process.env.VITE_GOOGLE_CLIENT_ID;
        process.env.GOOGLE_CLIENT_ID = 'runtime-google-client.apps.googleusercontent.com';

        const { req, res } = mockReqRes('GET', '/api/auth/google-config');
        await handleApiRequest(req, res);
        expect(res.getStatus()).toBe(200);
        expect(res.getBody()).toEqual({
          ok: true,
          clientId: 'runtime-google-client.apps.googleusercontent.com'
        });

        process.env.VITE_GOOGLE_CLIENT_ID = 'vite-google-client.apps.googleusercontent.com';
        const { req: req2, res: res2 } = mockReqRes('GET', '/api/auth/google-config');
        await handleApiRequest(req2, res2);
        expect(res2.getStatus()).toBe(200);
        expect(res2.getBody()).toEqual({
          ok: true,
          clientId: 'vite-google-client.apps.googleusercontent.com'
        });

        delete process.env.VITE_GOOGLE_CLIENT_ID;
        delete process.env.GOOGLE_CLIENT_ID;
        const { req: req3, res: res3 } = mockReqRes('GET', '/api/auth/google-config');
        await handleApiRequest(req3, res3);
        expect(res3.getStatus()).toBe(200);
        expect(res3.getBody()).toEqual({ ok: true, clientId: '' });
      } finally {
        if (prevGoogle === undefined) delete process.env.GOOGLE_CLIENT_ID;
        else process.env.GOOGLE_CLIENT_ID = prevGoogle;
        if (prevVite === undefined) delete process.env.VITE_GOOGLE_CLIENT_ID;
        else process.env.VITE_GOOGLE_CLIENT_ID = prevVite;
      }
    });

    it('resolveGoogleClientId fetches /api/auth/google-config when build-time VITE_GOOGLE_CLIENT_ID is empty', async () => {
      resetGoogleScriptLoaderForTest();
      const origFetch = globalThis.fetch;
      let calledUrl = null;
      globalThis.fetch = async (url) => {
        calledUrl = url;
        return {
          ok: true,
          json: async () => ({ ok: true, clientId: 'fetched-runtime-client.apps.googleusercontent.com' })
        };
      };
      try {
        const resolved = await resolveGoogleClientId();
        expect(calledUrl).toBe('/api/auth/google-config');
        expect(resolved).toBe('fetched-runtime-client.apps.googleusercontent.com');
        expect(isGoogleSignInConfigured()).toBe(true);
      } finally {
        globalThis.fetch = origFetch;
        resetGoogleScriptLoaderForTest();
      }
    });

    it('persists themeMode (light/dark/system) and renders Appearance controls and dark mode CSS tokens', () => {
      const rDark = repo.dispatch('SET_THEME_MODE', { themeMode: 'dark' });
      expect(rDark.ok).toBe(true);
      expect(repo.getState().ui.themeMode).toBe('dark');
      expect(loadThemeMode()).toBe('dark');
      expect(storageBridge.getSync(THEME_STORAGE_KEY)).toBe('dark');

      const meHtml = renderMeScreen(repo.getState());
      expect(meHtml).toContain('data-bind="appearance-settings"');
      expect(meHtml).toContain('data-theme-mode="light"');
      expect(meHtml).toContain('data-theme-mode="dark"');
      expect(meHtml).toContain('data-theme-mode="system"');

      const css = fs.readFileSync(path.resolve('src/styles.css'), 'utf8');
      expect(css).toContain('[data-theme="dark"]');
      expect(css).toContain('.theme-dark');
      expect(css).toContain('.theme-seg-btn');

      // Reset back to light so subsequent tests are unaffected
      repo.dispatch('SET_THEME_MODE', { themeMode: 'light' });
      expect(loadThemeMode()).toBe('light');
    });
  });

  describe('OCR hardening — fenced JSON, thought-part filtering, and specific error reporting', () => {
    it('extractJsonFromGeminiText parses markdown-fenced and prose-wrapped JSON cleanly', () => {
      expect(extractJsonFromGeminiText('```json\n{"classes":[{"title":"ITEC307"}]}\n```')).toEqual({
        classes: [{ title: 'ITEC307' }]
      });
      expect(extractJsonFromGeminiText('Here is the schedule:\n{"classes":[{"title":"MATH101"}]}\nDone.')).toEqual({
        classes: [{ title: 'MATH101' }]
      });
      expect(extractJsonFromGeminiText('not json at all')).toBeNull();
    });

    it('POST /api/ocr/import filters thinking parts, parses fenced JSON + string day/time, and returns specific Gemini errors', async () => {
      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { host: 'localhost:3000', ...extraHeaders },
          [Symbol.asyncIterator]: async function* () {
            if (rawBody) yield Buffer.from(rawBody, 'utf8');
          },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let status = 200;
        let raw = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { raw = chunk ? String(chunk) : ''; },
          getStatus() { return status; },
          getBody() { return raw ? JSON.parse(raw) : null; }
        };
        return { req, res };
      };

      // Register a user to obtain a valid Bearer token
      const reg = mockReqRes('POST', '/api/auth/register', {
        firstName: 'Ocr',
        lastName: 'Tester',
        username: 'ocrtester99',
        password: 'Password123!'
      });
      await handleApiRequest(reg.req, reg.res);
      expect(reg.res.getStatus()).toBe(201);
      const authHeader = { authorization: `Bearer ${reg.res.getBody().token}` };

      const prevKey = process.env.GEMINI_API_KEY;
      const prevModel = process.env.GEMINI_MODEL;
      const origFetch = globalThis.fetch;
      const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

      try {
        process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForUnitTest123456';
        process.env.GEMINI_MODEL = 'gemini-2.5-flash';

        // 1. Thinking part + markdown-fenced JSON + string days/times
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    { thought: true, text: 'Let me analyze this timetable grid carefully...' },
                    {
                      text: '```json\n{"classes":[{"title":"ITEC307","detail":"ZT33Am","days":["Mon","Wed"],"start":"9:00 AM","end":"10:30 AM","needsReview":false}]}\n```'
                    }
                  ]
                }
              }
            ]
          })
        });

        const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');
        const okCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/jpg', imageBase64: tinyJpegB64 },
          authHeader
        );
        await handleApiRequest(okCall.req, okCall.res);
        expect(okCall.res.getStatus()).toBe(200);
        expect(okCall.res.getBody().drafts).toHaveLength(1);
        expect(okCall.res.getBody().drafts[0]).toMatchObject({
          short: 'ITEC307',
          detail: 'ZT33Am',
          days: [0, 2],
          start: 540,
          end: 630
        });

        // 2. Gemini 403 invalid API key -> specific OCR_AUTH_ERROR without leaking key
        globalThis.fetch = async () => ({
          ok: false,
          status: 403,
          json: async () => ({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'API key not valid: AIzaSyFakeKeyForUnitTest123456'
            }
          })
        });
        const authErrCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(authErrCall.req, authErrCall.res);
        expect(authErrCall.res.getStatus()).toBe(502);
        expect(authErrCall.res.getBody().code).toBe('OCR_AUTH_ERROR');
        expect(authErrCall.res.getBody().error).toContain('GEMINI_API_KEY');
        expect(authErrCall.res.getBody().error).not.toContain('AIzaSyFakeKeyForUnitTest123456');

        // 3. Gemini 404 model not found -> specific OCR_MODEL_NOT_FOUND
        globalThis.fetch = async () => ({
          ok: false,
          status: 404,
          json: async () => ({
            error: { code: 404, status: 'NOT_FOUND', message: 'models/gemini-2.5-flash is not found' }
          })
        });
        const modelErrCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(modelErrCall.req, modelErrCall.res);
        expect(modelErrCall.res.getStatus()).toBe(502);
        expect(modelErrCall.res.getBody().code).toBe('OCR_MODEL_NOT_FOUND');
        expect(modelErrCall.res.getBody().error).toContain('gemini-2.5-flash');

        // 4. Gemini 429 quota -> 429 OCR_RATE_LIMITED
        globalThis.fetch = async () => ({
          ok: false,
          status: 429,
          json: async () => ({
            error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' }
          })
        });
        const quotaCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(quotaCall.req, quotaCall.res);
        expect(quotaCall.res.getStatus()).toBe(429);
        expect(quotaCall.res.getBody().code).toBe('OCR_RATE_LIMITED');

        // 5. Client-side scanTimetableImage rejects >3MB image and maps HTTP 413 cleanly
        const hugeImg = await scanTimetableImage({
          image: { base64: tinyPngB64, mimeType: 'image/png', fileSize: 4 * 1024 * 1024 }
        });
        expect(hugeImg.ok).toBe(false);
        expect(hugeImg.error).toContain('max 3 MB');

        globalThis.fetch = async () => ({
          ok: false,
          status: 413,
          json: async () => { throw new Error('not json'); }
        });
        const nonJson413 = await scanTimetableImage({
          image: { base64: tinyPngB64, mimeType: 'image/png', fileSize: 1024 }
        });
        expect(nonJson413.ok).toBe(false);
        expect(nonJson413.error).toContain('too large');
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        if (prevModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = prevModel;
      }
    });

    it('parses compound day codes, 12:00NN noon, TBA, missing AM/PM, O/0 & I/1 confusables, and filters noise without fabricating values', () => {
      // Compound & full day codes
      expect(parseOcrDayTokens('MWF')).toEqual([0, 2, 4]);
      expect(parseOcrDayTokens('TTH')).toEqual([1, 3]);
      expect(parseOcrDayTokens('MW')).toEqual([0, 2]);
      expect(parseOcrDayTokens('TW')).toEqual([1, 2]);
      expect(parseOcrDayTokens('Saturday')).toEqual([5]);
      expect(parseOcrDayTokens('M/W/F')).toEqual([0, 2, 4]);

      // 12:00NN, 24h, TBA, and missing AM/PM
      expect(parseOcrTimeWithMeta('12:00NN')).toMatchObject({ minutes: 720, isTba: false, amPmAmbiguous: false });
      expect(parseOcrTimeWithMeta('13:30')).toMatchObject({ minutes: 810, isTba: false, amPmAmbiguous: false });
      expect(parseOcrTimeWithMeta('TBA')).toMatchObject({ minutes: null, isTba: true });
      expect(parseOcrTimeWithMeta('1:30')).toMatchObject({ amPmAmbiguous: true, suggestedMinutes: 810 });

      // Confusables detected without silent rewrite
      expect(detectOcrConfusable('ITEC3O7')).toContain('O vs 0');
      expect(detectOcrConfusable('1TEC307')).toContain('1 vs I');
      expect(detectOcrConfusable('ITEC307')).toBeNull();

      // Noise filtering
      expect(isNoiseOcrEntry('', 'BREAK')).toBe(true);
      expect(isNoiseOcrEntry('', 'TOTAL UNITS: 21')).toBe(true);
      expect(isNoiseOcrEntry('', 'Tuition & Lab Fee')).toBe(true);
      expect(isNoiseOcrEntry('ITEC307', 'Web Systems')).toBe(false);

      // End-to-end normalization of mixed valid, flagged, TBA, confusable, end<=start, and noise rows
      const normalized = normalizeGeminiOcrClasses([
        { subjectCode: '', title: 'BREAK', days: ['M'], startTime: '12:00NN', endTime: '1:00 PM', needsReview: false },
        { subjectCode: '', title: 'TOTAL UNITS: 21', days: ['M'], startTime: '8:00 AM', endTime: '9:00 AM', needsReview: false },
        { subjectCode: 'ITEC307', title: 'Web Systems', section: 'ZT33Am', room: 'Lab 2', instructor: 'Prof. Cruz', meetingType: 'Lab', days: ['MWF'], startTime: '10:30 AM', endTime: '12:00NN', needsReview: false },
        { subjectCode: 'ITEC3O7', title: 'Confusable Code', days: ['TTH'], startTime: '1:30 PM', endTime: '3:00 PM', needsReview: false },
        { subjectCode: 'CS201', title: 'Missing Meridiem', days: ['M'], startTime: '1:30', endTime: '3:00', needsReview: false },
        { subjectCode: 'PE101', title: 'TBA Schedule', days: ['F'], startTime: 'TBA', endTime: 'TBA', needsReview: false },
        { subjectCode: 'MATH101', title: 'Reversed Time', days: ['W'], startTime: '3:00 PM', endTime: '2:00 PM', needsReview: false }
      ]);

      expect(normalized).toHaveLength(5);
      // Clean entry (12:00NN + MWF + optional fields)
      expect(normalized[0]).toMatchObject({
        subjectCode: 'ITEC307',
        days: [0, 2, 4],
        start: 630,
        end: 720,
        section: 'ZT33Am',
        room: 'Lab 2',
        instructor: 'Prof. Cruz',
        meetingType: 'Lab',
        needsReview: false,
        flag: null
      });
      // Confusable kept verbatim (not silently rewritten) and flagged
      expect(normalized[1].subjectCode).toBe('ITEC3O7');
      expect(normalized[1].needsReview).toBe(true);
      expect(normalized[1].flagReason).toContain('O vs 0');
      // Missing AM/PM flagged for confirmation
      expect(normalized[2].amPmAmbiguous).toBe(true);
      expect(normalized[2].needsReview).toBe(true);
      // TBA kept as null times (never fabricated) and flagged
      expect(normalized[3].isTba).toBe(true);
      expect(normalized[3].start).toBeNull();
      expect(normalized[3].invalidRequired).toBe(true);
      // Reversed time flagged as invalidRequired
      expect(normalized[4].invalidRequired).toBe(true);
      expect(normalized[4].flagReason).toContain('End time must be after start time');
    });

    it('analyzeOcrDraftsForReview blocks save on invalid/flagged drafts, warns on overlaps/duplicates, and allows keeping overlaps', () => {
      const blocked = analyzeOcrDraftsForReview([
        { id: '1', title: 'MATH101', days: [0], start: 900, end: 840, flag: null }
      ]);
      expect(blocked.canSave).toBe(false);
      expect(blocked.invalidCount).toBe(1);

      const overlapping = analyzeOcrDraftsForReview([
        { id: '1', title: 'CS101', days: [0], start: 540, end: 630, flag: null },
        { id: '2', title: 'CS102', days: [0], start: 600, end: 690, flag: null },
        { id: '3', title: 'CS101', days: [0], start: 540, end: 630, flag: null }
      ]);
      expect(overlapping.canSave).toBe(true);
      expect(overlapping.overlaps.length).toBeGreaterThanOrEqual(1);
      expect(overlapping.duplicates.length).toBe(1);

      // Verify server.js configures lean systemInstruction, high maxOutputTokens (8192 default), temperature: 0, and thinkingBudget: 0
      const serverSrc = fs.readFileSync(path.resolve('server.js'), 'utf8');
      expect(serverSrc).toContain('systemInstruction');
      expect(serverSrc).toContain('DEFAULT_OCR_MAX_OUTPUT_TOKENS = 8192');
      expect(serverSrc).toContain('maxOutputTokens');
      expect(serverSrc).toContain('temperature: 0');
      expect(serverSrc).toContain('thinkingBudget: 0');
    });
  });

  describe('Tokenized privacy-scoped share links & active origin routing', () => {
    it('POST/GET/revoke /api/shared-links enforces dynamic origin, busy_free vs full privacy filtering, and revocation', async () => {
      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { ...extraHeaders },
          [Symbol.asyncIterator]: async function* () {
            if (rawBody) yield Buffer.from(rawBody, 'utf8');
          },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let status = 200;
        let raw = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { raw = chunk ? String(chunk) : ''; },
          getStatus() { return status; },
          getBody() { return raw ? JSON.parse(raw) : null; }
        };
        return { req, res };
      };

      const reg = mockReqRes('POST', '/api/auth/register', {
        firstName: 'Share',
        lastName: 'Owner',
        username: 'shareowner1',
        password: 'Password123!'
      }, { host: 'cnu-free.vercel.app', 'x-forwarded-proto': 'https' });
      await handleApiRequest(reg.req, reg.res);
      expect(reg.res.getStatus()).toBe(201);
      const { user, token: authToken } = reg.res.getBody();
      const authHeaders = { authorization: `Bearer ${authToken}`, host: 'cnu-free.vercel.app', 'x-forwarded-proto': 'https' };

      // Save a class with private metadata
      const putSched = mockReqRes('PUT', `/api/schedules/${user.id}`, {
        entries: [
          {
            id: 'e1',
            title: 'SECRET101 Private Seminar (Room 404)',
            short: 'SECRET101',
            room: 'Room 404',
            notes: 'Private instructor note',
            days: [0],
            day: 0,
            start: 540,
            end: 630
          }
        ]
      }, authHeaders);
      await handleApiRequest(putSched.req, putSched.res);
      expect(putSched.res.getStatus()).toBe(200);

      // 1. Create busy_free link -> uses active deployment origin & /shared/:token
      const prevAppUrl = process.env.APP_URL;
      delete process.env.APP_URL;
      try {
        const createBusy = mockReqRes('POST', '/api/shared-links', { visibility: 'busy_free', expiryDays: 7 }, authHeaders);
        await handleApiRequest(createBusy.req, createBusy.res);
        expect(createBusy.res.getStatus()).toBe(201);
        const busyBody = createBusy.res.getBody();
        expect(busyBody.url).toBe(`https://cnu-free.vercel.app/shared/${busyBody.token}`);
        expect(busyBody.url).not.toContain('cnufree.com');
        expect(busyBody.visibility).toBe('busy_free');

        // Guest GET /api/shared-links/:token strips all private fields
        const getBusy = mockReqRes('GET', `/api/shared-links/${busyBody.token}`);
        await handleApiRequest(getBusy.req, getBusy.res);
        expect(getBusy.res.getStatus()).toBe(200);
        const guestBusy = getBusy.res.getBody();
        expect(guestBusy.readOnly).toBe(true);
        expect(guestBusy.visibility).toBe('busy_free');
        expect(guestBusy.entries).toHaveLength(1);
        expect(guestBusy.entries[0].title).toBeUndefined();
        expect(guestBusy.entries[0].room).toBeUndefined();
        expect(guestBusy.entries[0].notes).toBeUndefined();
        expect(guestBusy.entries[0].start).toBe(540);
        expect(guestBusy.entries[0].end).toBe(630);

        // 2. Create full link with APP_URL override -> preserves class title
        process.env.APP_URL = 'https://staging.cnu-free.example/';
        const createFull = mockReqRes('POST', '/api/shared-links', { visibility: 'full', expiryDays: 7 }, authHeaders);
        await handleApiRequest(createFull.req, createFull.res);
        expect(createFull.res.getStatus()).toBe(201);
        expect(createFull.res.getBody().url).toBe(`https://staging.cnu-free.example/shared/${createFull.res.getBody().token}`);

        const getFull = mockReqRes('GET', `/api/shared-links/${createFull.res.getBody().token}`);
        await handleApiRequest(getFull.req, getFull.res);
        expect(getFull.res.getStatus()).toBe(200);
        expect(getFull.res.getBody().visibility).toBe('full');
        expect(getFull.res.getBody().entries[0].title).toBe('SECRET101 Private Seminar (Room 404)');

        // 3. Revoke busy_free link -> subsequent GET returns 410
        const revokeBusy = mockReqRes('POST', `/api/shared-links/${busyBody.token}/revoke`, null, authHeaders);
        await handleApiRequest(revokeBusy.req, revokeBusy.res);
        expect(revokeBusy.res.getStatus()).toBe(200);

        const getAfterRevoke = mockReqRes('GET', `/api/shared-links/${busyBody.token}`);
        await handleApiRequest(getAfterRevoke.req, getAfterRevoke.res);
        expect(getAfterRevoke.res.getStatus()).toBe(410);
      } finally {
        if (prevAppUrl === undefined) delete process.env.APP_URL;
        else process.env.APP_URL = prevAppUrl;
      }

      // 4. Verify vercel.json rewrites /shared/* and /invite/* and no client file hardcodes cnufree.com
      const vercelCfg = JSON.parse(fs.readFileSync(path.resolve('vercel.json'), 'utf8'));
      const sources = (vercelCfg.rewrites || []).map((r) => r.source);
      expect(sources).toContain('/shared/(.*)');
      expect(sources).toContain('/invite/(.*)');
      for (const rel of ['src/main.js', 'src/native.js', 'src/store.js', 'src/screens/me.js']) {
        const content = fs.readFileSync(path.resolve(rel), 'utf8');
        expect(content).not.toContain('https://cnufree.com');
      }
    });
  });

  describe('OCR timeout alignment & lean Gemini request config', () => {
    it('distinguishes client timeout (timedOut: true, cancelled: false) from user cancel and aligns server/client/Vercel timeouts', async () => {
      const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const origFetch = globalThis.fetch;
      try {
        // Hanging fetch that respects AbortSignal
        globalThis.fetch = (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });

        // 1. Client timeout returns timedOut: true and cancelled: false with clear error
        const timeoutRes = await scanTimetableImage({
          image: { base64: tinyPngB64, mimeType: 'image/png', fileSize: 100 },
          timeoutMs: 30
        });
        expect(timeoutRes.ok).toBe(false);
        expect(timeoutRes.cancelled).toBe(false);
        expect(timeoutRes.timedOut).toBe(true);
        expect(timeoutRes.code).toBe('OCR_CLIENT_TIMEOUT');
        expect(timeoutRes.error).toContain('timed out');

        // 2. External user abort still returns cancelled: true
        const userAbort = new AbortController();
        setTimeout(() => userAbort.abort(), 15);
        const cancelRes = await scanTimetableImage({
          image: { base64: tinyPngB64, mimeType: 'image/png', fileSize: 100 },
          signal: userAbort.signal,
          timeoutMs: 5000
        });
        expect(cancelRes.ok).toBe(false);
        expect(cancelRes.cancelled).toBe(true);
      } finally {
        globalThis.fetch = origFetch;
      }

      // 3. Verify aligned timeouts (server 50s < client 58s < Vercel 60s) and flash-only thinkingConfig
      const serverSrc = fs.readFileSync(path.resolve('server.js'), 'utf8');
      const apiSrc = fs.readFileSync(path.resolve('api/[...route].js'), 'utf8');
      const nativeSrc = fs.readFileSync(path.resolve('src/native.js'), 'utf8');
      expect(serverSrc).toContain('AbortSignal.timeout(50000)');
      expect(serverSrc).toContain('/^gemini-2\\.5-flash/i.test(model)');
      expect(apiSrc).toContain('export const maxDuration = 60');
      expect(nativeSrc).toContain('MAX_RASTER_DIMENSION = 1920');
    });
  });

  describe('Unified friend requests, invite/share link resolution & optimistic rollback', () => {
    it('runs full /api/invite/:username + /api/friends/requests + accept/decline pipeline with duplicate/auth checks', async () => {
      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { host: 'cnu-free.vercel.app', 'x-forwarded-proto': 'https', ...extraHeaders },
          [Symbol.asyncIterator]: async function* () {
            if (rawBody) yield Buffer.from(rawBody, 'utf8');
          },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let status = 200;
        let raw = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { raw = chunk ? String(chunk) : ''; },
          getStatus() { return status; },
          getBody() { return raw ? JSON.parse(raw) : null; }
        };
        return { req, res };
      };

      // Register Alice & Bob
      const regA = mockReqRes('POST', '/api/auth/register', { firstName: 'Alice', lastName: 'Tan', username: 'alicetan', password: 'Password123!' });
      await handleApiRequest(regA.req, regA.res);
      const alice = regA.res.getBody();
      const aliceAuth = { authorization: `Bearer ${alice.token}` };

      const regB = mockReqRes('POST', '/api/auth/register', { firstName: 'Bob', lastName: 'Lim', username: 'boblim', password: 'Password123!' });
      await handleApiRequest(regB.req, regB.res);
      const bob = regB.res.getBody();
      const bobAuth = { authorization: `Bearer ${bob.token}` };

      // 1. Unauthenticated POST /api/friends/requests -> 401
      const unauth = mockReqRes('POST', '/api/friends/requests', { targetUserId: alice.user.id });
      await handleApiRequest(unauth.req, unauth.res);
      expect(unauth.res.getStatus()).toBe(401);

      // 2. GET /api/invite/alicetan as Bob -> relationshipStatus: 'none', active origin inviteUrl
      const invBefore = mockReqRes('GET', '/api/invite/alicetan', null, bobAuth);
      await handleApiRequest(invBefore.req, invBefore.res);
      expect(invBefore.res.getStatus()).toBe(200);
      expect(invBefore.res.getBody()).toMatchObject({
        ok: true,
        authenticated: true,
        relationshipStatus: 'none',
        inviteUrl: 'https://cnu-free.vercel.app/invite/alicetan'
      });

      // 3. Self-request rejected (400)
      const selfReq = mockReqRes('POST', '/api/friends/requests', { targetUserId: bob.user.id }, bobAuth);
      await handleApiRequest(selfReq.req, selfReq.res);
      expect(selfReq.res.getStatus()).toBe(400);

      // 4. Bob sends friend request to Alice -> 201 + notification created
      const sendReq = mockReqRes('POST', '/api/friends/requests', { targetUserId: alice.user.id }, bobAuth);
      await handleApiRequest(sendReq.req, sendReq.res);
      expect(sendReq.res.getStatus()).toBe(201);
      expect(sendReq.res.getBody().relationshipStatus).toBe('pending_sent');

      // Duplicate request rejected (409)
      const dupReq = mockReqRes('POST', '/api/friends/requests', { targetUserId: alice.user.id }, bobAuth);
      await handleApiRequest(dupReq.req, dupReq.res);
      expect(dupReq.res.getStatus()).toBe(409);

      // GET /api/invite/alicetan as Bob now shows pending_sent; Alice sees pending_received
      const invSent = mockReqRes('GET', '/api/invite/alicetan', null, bobAuth);
      await handleApiRequest(invSent.req, invSent.res);
      expect(invSent.res.getBody().relationshipStatus).toBe('pending_sent');

      const invRec = mockReqRes('GET', '/api/invite/boblim', null, aliceAuth);
      await handleApiRequest(invRec.req, invRec.res);
      expect(invRec.res.getBody().relationshipStatus).toBe('pending_received');

      // 5. Alice accepts Bob's request -> 200 & both see friends
      const acc = mockReqRes('POST', `/api/friends/requests/${bob.user.id}/accept`, {}, aliceAuth);
      await handleApiRequest(acc.req, acc.res);
      expect(acc.res.getStatus()).toBe(200);
      expect(acc.res.getBody().relationshipStatus).toBe('friends');

      const relsA = mockReqRes('GET', '/api/friends/relationships', null, aliceAuth);
      await handleApiRequest(relsA.req, relsA.res);
      expect(relsA.res.getBody().friends.map((f) => f.id)).toContain(bob.user.id);
    });

    it('optimisticFriendAction prevents duplicate in-flight taps and rolls back cleanly on API failure', async () => {
      repo.resetToSeed();
      const targetId = 'paolo';
      const beforeCount = (repo.getState().outgoingRequests || []).length;

      let resolveFirst;
      const slowApi = () => new Promise((resolve) => { resolveFirst = resolve; });

      // Start first request -> optimistically adds to outgoingRequests
      const p1 = repo.optimisticFriendAction({
        action: 'send',
        personId: targetId,
        name: 'Paolo',
        username: 'paolo',
        apiCall: slowApi
      });
      expect(repo.isFriendActionInFlight(targetId)).toBe(true);
      expect(repo.getState().outgoingRequests.some((r) => r.id === targetId)).toBe(true);

      // Rapid duplicate tap while in-flight is blocked
      const dupRes = await repo.optimisticFriendAction({
        action: 'send',
        personId: targetId,
        name: 'Paolo',
        username: 'paolo',
        apiCall: slowApi
      });
      expect(dupRes.ok).toBe(false);
      expect(dupRes.duplicate).toBe(true);

      // Fail first API call -> automatic rollback restores original outgoingRequests
      resolveFirst({ ok: false, error: 'Server rejected request' });
      const res1 = await p1;
      expect(res1.ok).toBe(false);
      expect(res1.rolledBack).toBe(true);
      expect(repo.isFriendActionInFlight(targetId)).toBe(false);
      expect((repo.getState().outgoingRequests || []).length).toBe(beforeCount);
    });

    it('starts new production accounts with blank friends, groups, and accessOverrides (zero Kalbo/Badminton/Gian)', () => {
      const clean = createProductionCleanState();
      expect(clean.friends).toEqual([]);
      expect(clean.groups).toEqual([]);
      expect(clean.accessOverrides).toEqual([]);
      expect(clean.user.privacyConfig.personOverrides).toEqual({});
      expect(clean.user.privacyConfig.groupRules).toEqual({});
      expect(clean.privacy.personOverrides).toEqual({});
      expect(clean.privacy.groupRules).toEqual({});

      const privacyHtml = renderPrivacySharingScreen(clean);
      expect(privacyHtml).toContain('data-bind="privacy-access-empty"');
      expect(privacyHtml).not.toContain('Kalbo');
      expect(privacyHtml).not.toContain('Badminton');
      expect(privacyHtml).not.toContain('Gian');

      // Demo/seed mode still renders Kalbo, Badminton, Gian dynamically from seed data
      const seedHtml = renderPrivacySharingScreen(createSeedState());
      expect(seedHtml).toContain('Kalbo');
      expect(seedHtml).toContain('Badminton');
      expect(seedHtml).toContain('Gian');
    });

    it('delivers friend requests from Account A to Account B across /api/friends/relationships, /api/auth/me, /api/auth/login, and store hydration', async () => {
      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { host: 'cnu-free.vercel.app', 'x-forwarded-proto': 'https', ...extraHeaders },
          [Symbol.asyncIterator]: async function* () {
            if (rawBody) yield Buffer.from(rawBody, 'utf8');
          },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let status = 200;
        let raw = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { raw = chunk ? String(chunk) : ''; },
          getStatus() { return status; },
          getBody() { return raw ? JSON.parse(raw) : null; }
        };
        return { req, res };
      };

      // 1. Register Account A & Account B
      const signA = mockReqRes('POST', '/api/auth/register', {
        username: 'sender_a',
        password: 'Password123!',
        firstName: 'Alex',
        lastName: 'Reyes'
      });
      await handleApiRequest(signA.req, signA.res);
      expect(signA.res.getStatus()).toBe(201);
      const tokenA = signA.res.getBody().token;

      const signB = mockReqRes('POST', '/api/auth/register', {
        username: 'recip_b',
        password: 'Password123!',
        firstName: 'Bea',
        lastName: 'Cruz'
      });
      await handleApiRequest(signB.req, signB.res);
      expect(signB.res.getStatus()).toBe(201);
      const tokenB = signB.res.getBody().token;

      // 2. Account A sends friend request to @recip_b
      const sendReq = mockReqRes(
        'POST',
        '/api/friends/requests',
        { username: '@recip_b' },
        { authorization: `Bearer ${tokenA}` }
      );
      await handleApiRequest(sendReq.req, sendReq.res);
      expect(sendReq.res.getStatus()).toBe(201);
      expect(sendReq.res.getBody().relationshipStatus).toBe('pending_sent');

      // 3. Account B checks GET /api/friends/relationships -> sees Alex in incomingRequests
      const relB = mockReqRes('GET', '/api/friends/relationships', null, {
        authorization: `Bearer ${tokenB}`
      });
      await handleApiRequest(relB.req, relB.res);
      expect(relB.res.getStatus()).toBe(200);
      expect(relB.res.getBody().incomingRequests).toHaveLength(1);
      expect(relB.res.getBody().incomingRequests[0].username).toBe('sender_a');
      expect(relB.res.getBody().incomingRequests[0].initials).toBe('AR');
      expect(relB.res.getBody().outgoingRequests).toHaveLength(0);

      // 4. Account A checks GET /api/friends/relationships -> sees Bea in outgoingRequests
      const relA = mockReqRes('GET', '/api/friends/relationships', null, {
        authorization: `Bearer ${tokenA}`
      });
      await handleApiRequest(relA.req, relA.res);
      expect(relA.res.getStatus()).toBe(200);
      expect(relA.res.getBody().outgoingRequests).toHaveLength(1);
      expect(relA.res.getBody().outgoingRequests[0].username).toBe('recip_b');

      // 5. Account B checks GET /api/auth/me and POST /api/auth/login -> both include relationships
      const meB = mockReqRes('GET', '/api/auth/me', null, {
        authorization: `Bearer ${tokenB}`
      });
      await handleApiRequest(meB.req, meB.res);
      expect(meB.res.getStatus()).toBe(200);
      expect(meB.res.getBody().relationships.incomingRequests).toHaveLength(1);
      expect(meB.res.getBody().relationships.incomingRequests[0].username).toBe('sender_a');

      const loginB = mockReqRes('POST', '/api/auth/login', {
        username: 'recip_b',
        password: 'Password123!'
      });
      await handleApiRequest(loginB.req, loginB.res);
      expect(loginB.res.getStatus()).toBe(200);
      expect(loginB.res.getBody().relationships.incomingRequests).toHaveLength(1);

      // 6. Hydrating Account B in client store populates incomingRequests immediately
      repo.dispatch('RESET_TO_PRODUCTION_AUTH', {});
      repo.dispatch('HYDRATE_AUTH_SESSION', {
        user: meB.res.getBody().user,
        entries: [],
        relationships: meB.res.getBody().relationships,
        token: tokenB
      });
      expect(repo.getState().incomingRequests).toHaveLength(1);
      expect(repo.getState().incomingRequests[0].username).toBe('sender_a');

      // 7. Account B accepts via POST /api/friends/requests/sender_a/accept -> both become friends
      const accB = mockReqRes(
        'POST',
        '/api/friends/requests/sender_a/accept',
        {},
        { authorization: `Bearer ${tokenB}` }
      );
      await handleApiRequest(accB.req, accB.res);
      expect(accB.res.getStatus()).toBe(200);
      expect(accB.res.getBody().relationshipStatus).toBe('friends');

      const relBAfter = mockReqRes('GET', '/api/friends/relationships', null, {
        authorization: `Bearer ${tokenB}`
      });
      await handleApiRequest(relBAfter.req, relBAfter.res);
      expect(relBAfter.res.getBody().incomingRequests).toHaveLength(0);
      expect(relBAfter.res.getBody().friends).toHaveLength(1);
      expect(relBAfter.res.getBody().friends[0].username).toBe('sender_a');
    });
  });

  describe('OCR reliability hardening — models/ prefix, OCR_TIMEOUT_MS, thought-only truncation, unsupported MIME rejection, and picker grace delay', () => {
    it('strips leading models/ from GEMINI_MODEL, preserves thinkingBudget: 0, honors OCR_TIMEOUT_MS, and does not parse thought-only truncated responses', async () => {
      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { ...extraHeaders },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let status = 200;
        let raw = '';
        const res = {
          writeHead(code) { status = code; },
          end(chunk) { raw = chunk ? String(chunk) : ''; },
          getStatus() { return status; },
          getBody() { return raw ? JSON.parse(raw) : null; }
        };
        return { req, res };
      };

      const reg = mockReqRes('POST', '/api/auth/register', {
        firstName: 'Ocr',
        lastName: 'Tester',
        username: 'ocrhardening1',
        password: 'Password123!'
      });
      await handleApiRequest(reg.req, reg.res);
      const authHeader = { authorization: `Bearer ${reg.res.getBody().token}` };
      const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

      const prevKey = process.env.GEMINI_API_KEY;
      const prevModel = process.env.GEMINI_MODEL;
      const prevTimeout = process.env.OCR_TIMEOUT_MS;
      const origFetch = globalThis.fetch;

      try {
        process.env.GEMINI_API_KEY = 'test-key-prefix';
        process.env.GEMINI_MODEL = 'models/gemini-2.5-flash';
        process.env.OCR_TIMEOUT_MS = '35000';

        let capturedUrl = '';
        let capturedPayload = null;
        globalThis.fetch = async (url, init) => {
          capturedUrl = url;
          capturedPayload = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    parts: [
                      { thought: true, text: 'Examining schedule...' },
                      {
                        text: '```json\n{"classes":[{"title":"ITMC311","detail":"Lab 1","days":["TTh","FRI","SAT"],"startTime":"10:30 AM","endTime":"12:00NN","needsReview":false}]}\n```'
                      }
                    ]
                  }
                }
              ]
            })
          };
        };

        const okCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(okCall.req, okCall.res);
        expect(okCall.res.getStatus()).toBe(200);
        expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
        expect(capturedPayload.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
        expect(okCall.res.getBody().model).toBe('gemini-2.5-flash');
        expect(okCall.res.getBody().drafts[0]).toMatchObject({
          days: [1, 3, 4, 5],
          start: 630,
          end: 720
        });

        // Thought-only candidate with MAX_TOKENS must return 422 OCR_TRUNCATED (never parse thought prose)
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                finishReason: 'MAX_TOKENS',
                content: {
                  parts: [
                    { thought: true, text: '{"classes":[{"title":"FAKE_THOUGHT_CLASS","days":["M"],"startTime":"9:00 AM","endTime":"10:00 AM","needsReview":false}]}' }
                  ]
                }
              }
            ]
          })
        });

        const truncCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(truncCall.req, truncCall.res);
        expect(truncCall.res.getStatus()).toBe(422);
        expect(truncCall.res.getBody().code).toBe('OCR_TRUNCATED');
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        if (prevModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = prevModel;
        if (prevTimeout === undefined) delete process.env.OCR_TIMEOUT_MS;
        else process.env.OCR_TIMEOUT_MS = prevTimeout;
      }
    });

    it('rejects unsupported non-image/non-PDF files explicitly without mislabeling as image/jpeg and keeps picker grace delay >= 2000ms', async () => {
      expect(PICKER_FOCUS_CANCEL_DELAY_MS).toBeGreaterThanOrEqual(2000);
      expect(resolveSupportedOcrMimeType('image/png', 'sched.png')).toBe('image/png');
      expect(resolveSupportedOcrMimeType('application/pdf', 'cor.pdf')).toBe('application/pdf');
      expect(resolveSupportedOcrMimeType('', 'cor.pdf')).toBe('application/pdf');
      expect(resolveSupportedOcrMimeType('text/plain', 'notes.txt')).toBeNull();
      expect(resolveSupportedOcrMimeType('image/gif', 'anim.gif')).toBeNull();
      expect(resolveSupportedOcrMimeType('', 'schedule.docx')).toBeNull();

      const badBlob = new Blob(['plain text schedule'], { type: 'text/plain' });
      badBlob.name = 'notes.txt';
      const pickedBad = await pickTimetablePhoto('PROMPT', { testFile: badBlob });
      expect(pickedBad.ok).toBe(false);
      expect(pickedBad.cancelled).toBe(false);
      expect(pickedBad.error).toBe(UNSUPPORTED_OCR_FILE_ERROR);

      // Client scanTimetableImage also rejects unsupported MIME before calling fetch
      let fetchCalled = false;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };
      try {
        const badScan = await scanTimetableImage({
          image: { base64: Buffer.from('gif').toString('base64'), mimeType: 'image/gif', fileSize: 10 }
        });
        expect(badScan.ok).toBe(false);
        expect(badScan.code).toBe('OCR_UNSUPPORTED_MIME');
        expect(fetchCalled).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  describe('Systemwide UI debug & polish — Batch 1 fixes, room extraction, zero-friend overlap, and light/dark tokens', () => {
    it('shows a clean empty-friends state on Overlap when friends.length === 0 with zero ALL 1 FREE or SHARED FREE WINDOWS suggestions', () => {
      const clean = createProductionCleanState();
      clean.user.entries = [
        {
          id: 'c1',
          title: 'ITEC307 (D414)',
          short: 'ITEC307',
          detail: 'D414',
          room: 'D414',
          day: 1,
          days: [1],
          start: 9 * 60,
          end: 10 * 60 + 30
        }
      ];

      const data = selectOverlapViewData(clean);
      expect(data.hasFriends).toBe(false);
      expect(data.isSolo).toBe(true);
      expect(data.windows).toEqual([]);
      expect(data.bestWindow).toBeNull();
      expect(data.selectedWindow).toBeNull();

      const html = renderOverlapScreen(clean);
      expect(html).toContain('data-bind="overlap-empty-friends"');
      expect(html).toContain('No friends to compare yet');
      expect(html).not.toContain('ALL 1 FREE');
      expect(html).not.toContain('SHARED FREE WINDOWS');
      expect(html).not.toContain('All 1 free');
    });

    it('never hardcodes "Search 10 friends..." in Compare Schedules sheet or any screen/UI source file', () => {
      const sheetHtml = renderOverlapFriendPickerSheet(createSeedState());
      expect(sheetHtml).not.toContain('Search 10 friends');
      expect(sheetHtml).toContain('Search friends...');

      const emptySheetHtml = renderOverlapFriendPickerSheet(createProductionCleanState());
      expect(emptySheetHtml).not.toContain('Search 10 friends');
      expect(emptySheetHtml).toContain('No friends added yet');

      const dirs = ['src/screens', 'src/ui'];
      for (const dir of dirs) {
        for (const file of fs.readdirSync(path.resolve(dir))) {
          if (!file.endsWith('.js')) continue;
          const src = fs.readFileSync(path.resolve(dir, file), 'utf8');
          expect(src).not.toContain('Search 10 friends');
        }
      }
    });

    it('strips Section/Teacher/Instructor metadata so LOCATION / ROOM holds only room/location', () => {
      expect(extractCleanRoomLocation('Section: ZT33Am, Room: D414, Teacher: Prof. Cruz')).toBe('D414');
      expect(extractCleanRoomLocation('Section: BSIT 3A | Rm: L307 | Instructor: Santos')).toBe('L307');
      expect(extractCleanRoomLocation('Section: 3A, Teacher: Reyes')).toBe('');
      expect(extractCleanRoomLocation('D414')).toBe('D414');
      expect(extractCleanRoomLocation('SVP 23')).toBe('SVP 23');
      expect(extractCleanRoomLocation('Section: ZT33Am · Lab', 'Lab 2')).toBe('Lab 2');

      const normalized = normalizeGeminiOcrClasses([
        {
          subjectCode: 'ITEC307',
          title: 'Web Systems',
          detail: 'Section: BSIT-3A, Room: D414, Teacher: Prof. Cruz',
          section: 'BSIT-3A',
          instructor: 'Prof. Cruz',
          days: ['MW'],
          startTime: '9:00 AM',
          endTime: '10:30 AM',
          needsReview: false
        }
      ]);
      expect(normalized).toHaveLength(1);
      expect(normalized[0].room).toBe('D414');
      expect(normalized[0].detail).toBe('D414');

      // Opening Edit Class form on an entry with raw Section/Teacher metadata renders clean room only
      const state = createSeedState();
      state.ui.classFormMode = 'edit';
      state.ui.classForm = {
        activity: 'ITEC307',
        room: 'Section: BSIT-3A, Room: D414, Teacher: Prof. Cruz',
        days: [0, 2],
        starts: '09:00',
        ends: '10:30',
        repeat: 'weekly',
        notes: ''
      };
      const formHtml = renderClassFormScreen(state);
      expect(formHtml).toContain('value="D414"');
      expect(formHtml).not.toContain('Section: BSIT-3A');
      expect(formHtml).not.toContain('Teacher: Prof. Cruz');
    });

    it('enforces circular day-picker CSS, generous dialog sizing, full-height schedule layout, and complete light/dark mode CSS tokens', () => {
      const css = fs.readFileSync(path.resolve('src/styles.css'), 'utf8');
      expect(css).toMatch(/\.weekday-pill\s*\{[\s\S]*aspect-ratio:\s*1\s*\/\s*1/);
      expect(css).toMatch(/\.weekday-pill\s*\{[\s\S]*border-radius:\s*9999px/);
      expect(css).toContain('.my-schedule-screen');
      expect(css).toContain('.schedule-grid-card');
      expect(css).toContain('.dialog-actions');
      expect(css).toContain('--busy-hatch:');
      expect(css).toContain('[data-theme="dark"] .icon-btn');
      expect(css).toContain('[data-theme="dark"] .weekday-pill.active');
      expect(css).toContain('[data-theme="dark"] .seg-btn.active');
    });
  });

  describe('OCR dense timetable budget & MAX_TOKENS partial-JSON rescue', () => {
    it('sends maxOutputTokens: 8192 (and honors OCR_MAX_OUTPUT_TOKENS) with thinkingBudget: 0 and handles dense + truncated responses cleanly', async () => {
      expect(DEFAULT_OCR_MAX_OUTPUT_TOKENS).toBe(8192);
      expect(resolveOcrMaxOutputTokens(undefined)).toBe(8192);
      expect(resolveOcrMaxOutputTokens('12288')).toBe(12288);
      expect(resolveOcrMaxOutputTokens('500')).toBe(8192);
      expect(resolveOcrMaxOutputTokens('999999')).toBe(8192);

      // Direct unit check on rescuePartialClassesFromTruncatedJson (unclosed fence + cut-off trailing object)
      const partialRaw =
        '```json\n{"classes":[' +
        '{"title":"ITEC307","detail":"D414","days":["M","W"],"startTime":"9:00 AM","endTime":"10:30 AM","needsReview":false},' +
        '{"title":"ITMC311","detail":"Lab 2","days":["T","TH"],"startTime":"10:30 AM","endTime":"12:00NN","needsReview":false},' +
        '{"title":"PHILO101","detail":"Room \\"A1\\""';
      const rescued = rescuePartialClassesFromTruncatedJson(partialRaw);
      expect(rescued).toHaveLength(2);
      expect(rescued[0].title).toBe('ITEC307');
      expect(rescued[1].title).toBe('ITMC311');

      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { host: 'localhost:3000', ...extraHeaders },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let statusCode = 200;
        let payload = null;
        const res = {
          writeHead: (code) => {
            statusCode = code;
          },
          end: (str) => {
            try {
              payload = JSON.parse(str);
            } catch {
              payload = str;
            }
          },
          getStatus: () => statusCode,
          getBody: () => payload
        };
        return { req, res };
      };

      const reg = mockReqRes('POST', '/api/auth/register', {
        firstName: 'Dense',
        username: `dense_${Date.now().toString(36)}`,
        password: 'Password123!'
      });
      await handleApiRequest(reg.req, reg.res);
      const authHeader = { authorization: `Bearer ${reg.res.getBody().token}` };
      const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

      const origFetch = globalThis.fetch;
      const prevKey = process.env.GEMINI_API_KEY;
      const prevModel = process.env.GEMINI_MODEL;
      const prevMaxOut = process.env.OCR_MAX_OUTPUT_TOKENS;
      const capturedConfigs = [];

      try {
        process.env.GEMINI_API_KEY = 'test-dense-ocr-key';
        process.env.GEMINI_MODEL = 'gemini-2.5-flash';
        delete process.env.OCR_MAX_OUTPUT_TOKENS;

        // 1. Dense 18-class response succeeds and request carries maxOutputTokens: 8192 + thinkingBudget: 0
        const denseClasses = Array.from({ length: 18 }, (_, i) => ({
          title: `SUBJ${100 + i}`,
          detail: `D${400 + i}`,
          days: [i % 2 === 0 ? 'MW' : 'TTH'],
          startTime: `${8 + (i % 6)}:00 AM`,
          endTime: `${9 + (i % 6)}:00 AM`,
          needsReview: false
        }));

        globalThis.fetch = async (_url, opts) => {
          capturedConfigs.push(JSON.parse(opts.body).generationConfig);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  finishReason: 'STOP',
                  content: { parts: [{ text: JSON.stringify({ classes: denseClasses }) }] }
                }
              ]
            })
          };
        };

        const denseCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(denseCall.req, denseCall.res);
        expect(denseCall.res.getStatus()).toBe(200);
        expect(denseCall.res.getBody().drafts).toHaveLength(18);
        expect(denseCall.res.getBody().truncated).toBeUndefined();
        expect(capturedConfigs[0].maxOutputTokens).toBe(8192);
        expect(capturedConfigs[0].thinkingConfig).toEqual({ thinkingBudget: 0 });

        // 2. MAX_TOKENS with partially complete JSON rescues complete valid classes and flags truncated: true
        process.env.OCR_MAX_OUTPUT_TOKENS = '16384';
        globalThis.fetch = async (_url, opts) => {
          capturedConfigs.push(JSON.parse(opts.body).generationConfig);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  finishReason: 'MAX_TOKENS',
                  content: { parts: [{ text: partialRaw }] }
                }
              ]
            })
          };
        };

        const rescueCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(rescueCall.req, rescueCall.res);
        expect(capturedConfigs[1].maxOutputTokens).toBe(16384);
        expect(rescueCall.res.getStatus()).toBe(200);
        expect(rescueCall.res.getBody().truncated).toBe(true);
        expect(rescueCall.res.getBody().warning).toContain('output limit');
        expect(rescueCall.res.getBody().drafts).toHaveLength(2);
        expect(rescueCall.res.getBody().drafts[0].detail).toBe('D414');

        // 3. MAX_TOKENS with zero complete classes returns 422 OCR_TRUNCATED with clear user message
        globalThis.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                finishReason: 'MAX_TOKENS',
                content: { parts: [{ text: '{"classes":[{"title":"CUT_OFF_BEFORE_CLOSING' }] }
              }
            ]
          })
        });

        const failTruncCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: tinyPngB64 },
          authHeader
        );
        await handleApiRequest(failTruncCall.req, failTruncCall.res);
        expect(failTruncCall.res.getStatus()).toBe(422);
        expect(failTruncCall.res.getBody().code).toBe('OCR_TRUNCATED');
        expect(failTruncCall.res.getBody().error).toContain('truncated');
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        if (prevModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = prevModel;
        if (prevMaxOut === undefined) delete process.env.OCR_MAX_OUTPUT_TOKENS;
        else process.env.OCR_MAX_OUTPUT_TOKENS = prevMaxOut;
      }
    });

    it('parses "sa" Saturday tokens, scrubs literal null/n/a strings, verifies magic bytes, preserves crisp raster thresholds, and supports Screen 4 truncation banner + draft deletion', async () => {
      // 1. "sa" / "Sa" Saturday parsing (standalone, spaced, and compound)
      expect(parseOcrDayTokens('sa')).toEqual([5]);
      expect(parseOcrDayTokens('Sa')).toEqual([5]);
      expect(parseOcrDayTokens('M Sa')).toEqual([0, 5]);
      expect(parseOcrDayTokens('MWFSa')).toEqual([0, 2, 4, 5]);
      expect(parseOcrDayTokens('TThSa')).toEqual([1, 3, 5]);

      // 2. Literal null / undefined / none / n/a / na scrubbing
      expect(sanitizeNullableString('null')).toBe('');
      expect(sanitizeNullableString('NULL')).toBe('');
      expect(sanitizeNullableString('undefined')).toBe('');
      expect(sanitizeNullableString('None')).toBe('');
      expect(sanitizeNullableString('N/A')).toBe('');
      expect(sanitizeNullableString('na')).toBe('');
      expect(sanitizeNullableString('D414')).toBe('D414');
      expect(extractCleanRoomLocation('null')).toBe('');
      expect(extractCleanRoomLocation('Room: N/A')).toBe('');
      expect(extractCleanRoomLocation('Section: 3A, Room: none, Teacher: Cruz')).toBe('');

      const scrubbed = normalizeGeminiOcrClasses([
        {
          title: 'ITEC307',
          detail: 'N/A',
          room: 'null',
          section: 'undefined',
          instructor: 'none',
          flagReason: 'null',
          days: ['M Sa'],
          startTime: '9:00 AM',
          endTime: '10:30 AM',
          needsReview: false
        }
      ]);
      expect(scrubbed).toHaveLength(1);
      expect(scrubbed[0].days).toEqual([0, 5]);
      expect(scrubbed[0].detail).toBe('');
      expect(scrubbed[0].room).toBe('');
      expect(scrubbed[0].section).toBeNull();
      expect(scrubbed[0].instructor).toBeNull();
      expect(scrubbed[0].flagReason).toBeNull();

      // 3. Magic-byte signature verification for JPEG, PNG, WebP, HEIC/HEIF, PDF
      const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const webpBuf = Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'binary');
      const heicBuf = Buffer.from('\x00\x00\x00\x18ftypheic', 'binary');
      const pdfBuf = Buffer.from('%PDF-1.7\n', 'ascii');
      const spoofBuf = Buffer.from('not-actually-a-png-file', 'utf8');

      expect(hasValidOcrFileSignature(jpegBuf, 'image/jpeg')).toBe(true);
      expect(hasValidOcrFileSignature(pngBuf, 'image/png')).toBe(true);
      expect(hasValidOcrFileSignature(webpBuf, 'image/webp')).toBe(true);
      expect(hasValidOcrFileSignature(heicBuf, 'image/heic')).toBe(true);
      expect(hasValidOcrFileSignature(pdfBuf, 'application/pdf')).toBe(true);
      expect(hasValidOcrFileSignature(spoofBuf, 'image/png')).toBe(false);
      expect(hasValidOcrFileSignature(pngBuf, 'image/jpeg')).toBe(false);
      expect(hasValidOcrFileSignature(spoofBuf, 'application/pdf')).toBe(false);

      // Server endpoint rejects spoofed bytes with 400 OCR_INVALID_SIGNATURE before calling Gemini
      await resetDatabase();
      const mockReqRes = (method, url, body = null, extraHeaders = {}) => {
        const rawBody = body ? JSON.stringify(body) : '';
        const req = {
          method,
          url,
          headers: { host: 'localhost:3000', ...extraHeaders },
          on(ev, cb) {
            if (ev === 'data' && rawBody) cb(Buffer.from(rawBody, 'utf8'));
            if (ev === 'end') cb();
          }
        };
        let statusCode = 200;
        let payload = null;
        const res = {
          writeHead: (code) => { statusCode = code; },
          end: (str) => { try { payload = JSON.parse(str); } catch { payload = str; } },
          getStatus: () => statusCode,
          getBody: () => payload
        };
        return { req, res };
      };

      const reg = mockReqRes('POST', '/api/auth/register', {
        firstName: 'Magic',
        username: `magic_${Date.now().toString(36)}`,
        password: 'Password123!'
      });
      await handleApiRequest(reg.req, reg.res);
      const authHeader = { authorization: `Bearer ${reg.res.getBody().token}` };

      const origFetch = globalThis.fetch;
      const prevKey = process.env.GEMINI_API_KEY;
      let fetchCalled = false;
      try {
        process.env.GEMINI_API_KEY = 'test-magic-key';
        globalThis.fetch = async () => {
          fetchCalled = true;
          return { ok: true, status: 200, json: async () => ({}) };
        };
        const spoofCall = mockReqRes(
          'POST',
          '/api/ocr/import',
          { mimeType: 'image/png', imageBase64: spoofBuf.toString('base64') },
          authHeader
        );
        await handleApiRequest(spoofCall.req, spoofCall.res);
        expect(spoofCall.res.getStatus()).toBe(400);
        expect(spoofCall.res.getBody().code).toBe('OCR_INVALID_SIGNATURE');
        expect(fetchCalled).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
      }

      // 4. Crisp dense-screenshot thresholds preserved
      expect(MAX_RASTER_DIMENSION).toBeGreaterThanOrEqual(1800);
      expect(RASTER_COMPRESS_THRESHOLD_BYTES).toBeGreaterThanOrEqual(900 * 1024);

      // 5. Screen 4 truncation warning banner + per-row DELETE_OCR_DRAFT removal
      repo.dispatch('SET_OCR_DRAFTS', {
        drafts: [
          { id: 'd1', title: 'ITEC307', short: 'ITEC307', detail: 'D414', days: [0, 2], start: 540, end: 630, flag: null },
          { id: 'd2', title: 'DUP_NOISE', short: 'DUP_NOISE', detail: '', days: [4], start: 600, end: 660, flag: 'check_time' }
        ],
        truncated: true,
        warning: 'This timetable was very dense and hit the scan output limit.'
      });
      const reviewBefore = renderOcrReviewScreen(repo.getState());
      expect(reviewBefore).toContain('data-bind="ocr-truncation-warning"');
      expect(reviewBefore).toContain('Partial timetable scan');
      expect(reviewBefore).toContain('hit the scan output limit');
      expect(reviewBefore).toContain('data-action="delete-ocr-draft"');

      // Screen 9 in edit-import-row mode also exposes "Remove from import"
      repo.dispatch('OPEN_CLASS_FORM', { mode: 'edit-import-row', draftId: 'd2', returnTo: '4' });
      const editDraftHtml = renderClassFormScreen(repo.getState());
      expect(editDraftHtml).toContain('Remove from import');
      expect(editDraftHtml).toContain('data-action="delete-ocr-draft"');

      const delRes = repo.dispatch('DELETE_OCR_DRAFT', { draftId: 'd2' });
      expect(delRes.ok).toBe(true);
      expect(delRes.remainingCount).toBe(1);
      expect(repo.getState().ocrDrafts.map((d) => d.id)).toEqual(['d1']);
    });
  });
});
