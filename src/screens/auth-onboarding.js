/* ==========================================================================
   CNU FREE V2 — AUTH & TIMETABLE IMPORT FLOW (src/screens/auth-onboarding.js)
   Covers Screens 26, 27, 28, 24, 25, 4, 29
   Section 4.6, 4.9, 6.1, 6.2, 7 & Addendum B
   ========================================================================== */

import { ICONS } from '../ui/icons.js';
import { escapeHtml } from '../ui/avatar.js';
import {
  WEEKDAY_SHORT,
  DAY_WINDOW_START,
  DAY_WINDOW_END,
  now,
  formatTime12,
  getEntriesForDay,
  computeFreeIntervals
} from '../time.js';
import { canSaveOcrDrafts, countFlaggedOcrDrafts, analyzeOcrDraftsForReview, isOcrDraftInvalid } from '../ocr-mock.js';
import { selectBestWindowForMostPeople } from '../store.js';

function getCompactBlockLabel(entry) {
  const raw = String(entry?.short || entry?.code || entry?.title || 'Class').trim();
  const firstToken = raw.split(/\s+/)[0] || raw;
  return firstToken.length > 7 ? firstToken.slice(0, 7) : firstToken;
}

function buildSuccessRibbonSegments(entries = [], currentNow = now()) {
  const person = { entries };
  let targetDay = currentNow.dayIndex;
  let dayEntries = getEntriesForDay(person, targetDay);
  if (dayEntries.length === 0) {
    for (let d = 0; d < 7; d += 1) {
      const candidate = getEntriesForDay(person, d);
      if (candidate.length > 0) {
        targetDay = d;
        dayEntries = candidate;
        break;
      }
    }
  }

  const totalSpan = DAY_WINDOW_END - DAY_WINDOW_START;
  const freeIntervals = computeFreeIntervals(person, targetDay, DAY_WINDOW_START, DAY_WINDOW_END);
  const segments = [];

  for (const f of freeIntervals) {
    const s = Math.max(DAY_WINDOW_START, f.start);
    const e = Math.min(DAY_WINDOW_END, f.end);
    if (e > s) {
      segments.push({ type: 'free', start: s, end: e, label: 'Free' });
    }
  }

  for (const entry of dayEntries) {
    const s = Math.max(DAY_WINDOW_START, entry.start);
    const e = Math.min(DAY_WINDOW_END, entry.end);
    if (e > s) {
      segments.push({
        type: 'busy',
        start: s,
        end: e,
        label: getCompactBlockLabel(entry)
      });
    }
  }

  segments.sort((a, b) => a.start - b.start);
  if (segments.length === 0) {
    return [{ type: 'free', widthPct: 100, label: 'Free' }];
  }

  return segments.map((seg) => ({
    type: seg.type,
    widthPct: Math.max(4, ((seg.end - seg.start) / totalSpan) * 100),
    label: seg.label
  }));
}

/**
 * Screen 26: Signed Out / Welcome (Section 6.1)
 */
export function renderWelcomeScreen(state) {
  const showSignedOutNotice = state?.session?.signedOutNotice === true;
  const googleLoading = Boolean(state?.ui?.googleAuthLoading);
  const googleError = state?.ui?.googleAuthError || null;
  return `
    <div class="screen-scroll no-nav" data-screen-id="26">
      <div style="padding:20px 16px 10px; display:flex; flex-direction:column; gap:14px;">
        ${
          showSignedOutNotice
            ? `
              <div style="display:inline-flex; align-items:center; gap:8px; background:var(--busy-pill); padding:6px 12px; border-radius:999px; align-self:flex-start; font-size:12px; font-weight:700; color:var(--busy-text);">
                <span style="width:7px; height:7px; border-radius:50%; background:var(--muted);"></span>
                You've been signed out.
              </div>
            `
            : ''
        }

        <div class="card-dark" style="margin:0; padding:24px 20px;">
          <div style="display:flex; align-items:center; gap:10px; margin-bottom:14px;">
            <div style="width:36px; height:36px; border-radius:10px; background:rgba(108,242,162,0.16); display:flex; align-items:center; justify-content:center; flex-shrink:0;">
              ${ICONS.brandMark}
            </div>
            <div>
              <div style="font-family:var(--font-display); font-weight:800; font-size:16px;">cnu free</div>
              <div style="font-size:11px; color:var(--muted-dark);">University schedule companion</div>
            </div>
          </div>
          <h1 class="display-xl" style="color:#FFF; font-size:28px; margin-bottom:8px;">See who's free between classes.</h1>
          <p style="font-size:13px; color:var(--muted-dark); margin:0 0 18px; line-height:1.45;">
            Import your timetable from a photo, share free blocks with friends, and find time to meet without the group-chat back-and-forth.
          </p>

          <div style="background:rgba(255,255,255,0.08); border-radius:14px; padding:10px 12px;">
            <div style="display:flex; justify-content:space-between; font-size:11px; font-weight:800; color:var(--free-bright); margin-bottom:6px;">
              <span>TUE · 1:00 – 4:00 PM</span>
              <span>3 FREE TOGETHER</span>
            </div>
            <div style="display:flex; gap:4px; height:18px;">
              <div style="flex:2; background:var(--free-bright); border-radius:6px;"></div>
              <div style="flex:1; background:rgba(255,255,255,0.2); border-radius:6px;"></div>
              <div style="flex:2; background:var(--free-bright); border-radius:6px;"></div>
            </div>
          </div>
        </div>

        <div style="margin-top:8px; display:flex; flex-direction:column; gap:10px;">
          <button
            type="button"
            class="btn-google"
            data-action="google-sign-in"
            ${googleLoading ? 'disabled' : ''}
          >${ICONS.google}<span>${googleLoading ? 'Connecting to Google…' : 'Continue with Google'}</span></button>
          ${googleError ? `<div class="auth-inline-error" role="alert">${escapeHtml(googleError)}</div>` : ''}
          <div class="auth-divider" aria-hidden="true"><span>or</span></div>
          <button type="button" class="btn-primary" data-action="open-auth-create">Create account</button>
          <button
            type="button"
            class="btn-secondary btn-auth-secondary"
            data-action="open-auth-signin"
          >Sign in</button>
        </div>

        <p style="text-align:center; font-size:12px; color:var(--muted); margin-top:4px;">
          Your schedule is private by default. You choose who sees it.
        </p>
      </div>
    </div>
  `;
}

/**
 * Screen 27: Sign In / Create Account (Section 6.1 & Section 7)
 */
export function renderAuthScreen(state) {
  const mode = state.ui.authMode || 'signin';
  const isProd = state.dataMode === 'production';
  const form =
    state.ui.authForm ||
    (isProd
      ? { firstName: '', lastName: '', username: '', password: '' }
      : { firstName: 'Francis', lastName: '', username: 'francis', password: 'password123' });
  const errors = state.ui.authErrors || {};
  const forgotExpanded = Boolean(state.ui.forgotPasswordExpanded);
  const googleLoading = Boolean(state?.ui?.googleAuthLoading);
  const googleError = state?.ui?.googleAuthError || null;

  return `
    <div class="screen-scroll no-nav" data-screen-id="27">
      <div class="top-bar">
        <button type="button" class="back-btn" data-action="nav-back">
          ${ICONS.back} <span>Back</span>
        </button>
      </div>

      <div style="padding:4px 16px 14px;">
        <div class="eyebrow">${mode === 'create' ? 'CREATE ACCOUNT' : 'SIGN IN'}</div>
        <h1 class="display-xl" style="margin:4px 0 6px;">${mode === 'create' ? 'Join CNU Free' : 'Welcome back'}</h1>
        <p class="body-copy">${
          mode === 'create'
            ? 'Set up your profile so friends can find you and compare free windows.'
            : 'Enter your username and password to pick up where you left off.'
        }</p>
      </div>

      <div class="stack-gap">
        <div style="padding:0 16px; display:flex; flex-direction:column; gap:10px;">
          <button
            type="button"
            class="btn-google"
            data-action="google-sign-in"
            ${googleLoading ? 'disabled' : ''}
          >${ICONS.google}<span>${googleLoading ? 'Connecting to Google…' : 'Continue with Google'}</span></button>
          ${googleError ? `<div class="auth-inline-error" role="alert">${escapeHtml(googleError)}</div>` : ''}
          <div class="auth-divider" aria-hidden="true"><span>or</span></div>
        </div>

        <div class="card card-pad">
          ${
            mode === 'create'
              ? `
                <div class="form-row-2col" style="margin-bottom:12px;">
                  <div>
                    <label class="field-label" for="auth-first-name">FIRST NAME</label>
                    <input
                      id="auth-first-name"
                      type="text"
                      class="field-input ${errors.firstName ? 'error' : ''}"
                      value="${escapeHtml(form.firstName || '')}"
                      data-field="auth-firstName"
                    />
                    ${errors.firstName ? `<div class="field-error-text">${escapeHtml(errors.firstName)}</div>` : ''}
                  </div>
                  <div>
                    <label class="field-label" for="auth-last-name">LAST NAME</label>
                    <input
                      id="auth-last-name"
                      type="text"
                      class="field-input"
                      value="${escapeHtml(form.lastName || '')}"
                      data-field="auth-lastName"
                    />
                  </div>
                </div>
              `
              : ''
          }

          <div class="form-group">
            <label class="field-label" for="auth-username">USERNAME</label>
            <input
              id="auth-username"
              type="text"
              class="field-input ${errors.username ? 'error' : ''}"
              value="@${escapeHtml((form.username || '').replace(/^@/, ''))}"
              data-field="auth-username"
            />
            ${errors.username ? `<div class="field-error-text">${escapeHtml(errors.username)}</div>` : ''}
          </div>

          <div class="form-group" style="margin-bottom:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <label class="field-label" style="margin:0;" for="auth-password">PASSWORD</label>
              ${
                mode === 'signin'
                  ? `<button type="button" class="section-action" style="font-size:12px;" data-action="toggle-forgot-password">Forgot password?</button>`
                  : ''
              }
            </div>
            <input
              id="auth-password"
              type="password"
              class="field-input ${errors.password ? 'error' : ''}"
              style="margin-top:6px;"
              value="${escapeHtml(form.password || '')}"
              data-field="auth-password"
            />
            ${errors.password ? `<div class="field-error-text">${escapeHtml(errors.password)}</div>` : ''}
          </div>

          ${
            forgotExpanded && mode === 'signin'
              ? `
                <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--divider);">
                  <label class="field-label" for="forgot-email">RECOVERY EMAIL</label>
                  <div style="display:flex; flex-direction:column; gap:8px;">
                    <input
                      id="forgot-email"
                      type="email"
                      class="field-input"
                      value="${escapeHtml(state.ui.forgotPasswordEmail || (isProd ? '' : 'francis@cnu.edu.ph'))}"
                      placeholder="you@university.edu"
                      data-field="forgot-email"
                    />
                    <button type="button" class="pill-btn-ink" style="align-self:flex-start;" data-action="send-reset-link">Send reset link</button>
                  </div>
                </div>
              `
              : ''
          }
        </div>

        <div class="screen-gutter">
          <button
            type="button"
            class="btn-primary"
            data-action="submit-auth-form"
          >${mode === 'create' ? 'Create account' : 'Sign in'}</button>
        </div>

        <div style="text-align:center; font-size:13px; color:var(--muted); padding:4px 16px 8px;">
          ${
            mode === 'create'
              ? `Already have an account? <button type="button" class="section-action" style="display:inline;" data-action="toggle-auth-mode">Sign in</button>`
              : `New to CNU Free? <button type="button" class="section-action" style="display:inline;" data-action="toggle-auth-mode">Create an account</button>`
          }
        </div>
      </div>
    </div>
  `;
}

function formatUploadFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderPdfFileBadge(fileInfo) {
  const isPdf =
    Boolean(fileInfo?.isPdf) ||
    String(fileInfo?.mimeType || '').toLowerCase() === 'application/pdf' ||
    String(fileInfo?.filename || '').toLowerCase().endsWith('.pdf');
  if (!isPdf) return '';
  const name = fileInfo?.filename || 'schedule.pdf';
  const sizeLabel = formatUploadFileSize(fileInfo?.fileSize);
  const sub = sizeLabel ? `PDF document · ${sizeLabel}` : 'PDF document · All pages';
  return `
    <div class="pdf-file-badge" data-testid="ocr-pdf-badge">
      <div class="pdf-file-badge-icon">${ICONS.fileText}</div>
      <div class="pdf-file-badge-meta">
        <div class="pdf-file-badge-name">${escapeHtml(name)}</div>
        <div class="pdf-file-badge-sub">${escapeHtml(sub)}</div>
      </div>
      <span class="pdf-file-badge-pill">PDF</span>
    </div>
  `;
}

/**
 * Screen 28: Import Your Timetable (Upload / Camera / PDF) (Section 6.2)
 */
export function renderImportUploadScreen(state = {}) {
  const inlineError = state?.ui?.ocrError || '';
  const pdfBadge = renderPdfFileBadge(state?.ui?.importedTimetablePhoto);

  return `
    <div class="screen-scroll no-nav" data-screen-id="28">
      <div class="top-bar">
        <button type="button" class="back-btn" data-action="cancel-import-upload">Cancel</button>
        <span style="font-size:12px; font-weight:800; color:var(--muted);">STEP 1 OF 2</span>
      </div>

      <div style="padding:4px 16px 14px;">
        <h1 class="display-xl" style="margin-bottom:6px;">Import your timetable</h1>
        <p class="body-copy">Upload a screenshot, photo, or PDF of your class schedule. We'll turn it into your week in seconds.</p>
      </div>

      <div class="stack-gap import-upload-body">
        <input
          id="timetable-file-input"
          type="file"
          accept="image/*,application/pdf,.pdf"
          style="display:none;"
          data-field="timetable-file-input"
        />

        ${inlineError ? `<div class="screen-gutter"><div class="auth-inline-error" role="alert">${escapeHtml(inlineError)}</div></div>` : ''}
        ${pdfBadge ? `<div class="screen-gutter">${pdfBadge}</div>` : ''}

        <div class="screen-gutter">
          <button
            type="button"
            class="dropzone"
            style="width:100%;"
            data-action="pick-timetable-photo"
            data-source="PROMPT"
          >
            <div class="avatar avatar-lg av-mint" style="margin:0 auto 14px; color:var(--free-bright-text);">${ICONS.camera}</div>
            <div style="font-family:var(--font-display); font-size:18px; font-weight:800; color:var(--ink); margin-bottom:6px;">Add a photo or PDF of your timetable</div>
            <div class="row-sub" style="margin-bottom:16px; line-height:1.45;">Portal screenshots or schedule PDFs work best · PNG, JPG, or PDF (max 3 MB)</div>
            <div style="display:flex; justify-content:center; gap:8px; flex-wrap:wrap;">
              <span class="chip dropzone-tag">Course code</span>
              <span class="chip dropzone-tag">Days &amp; times</span>
              <span class="chip dropzone-tag">Room</span>
            </div>
          </button>
        </div>

        <div class="screen-gutter">
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
            <button
              type="button"
              class="btn-primary"
              style="gap:8px; font-size:13px;"
              data-action="pick-timetable-photo"
              data-source="CAMERA"
            >${ICONS.camera} Take photo</button>
            <button
              type="button"
              class="btn-secondary btn-auth-secondary"
              style="gap:8px; font-size:13px;"
              data-action="pick-timetable-photo"
              data-source="PHOTOS"
            >${ICONS.fileText} Choose file</button>
          </div>
        </div>

        <div class="card card-pad" style="padding:16px;">
          <div class="eyebrow" style="margin-bottom:10px;">FOR BEST RESULTS</div>
          <div style="display:flex; flex-direction:column; gap:10px; font-size:13px; color:var(--secondary-text); font-weight:600; line-height:1.45;">
            <div style="display:flex; align-items:flex-start; gap:10px;"><span style="color:var(--free-outline); flex-shrink:0; margin-top:1px;">${ICONS.check}</span><span>Crop so Monday–Saturday and all hours fit, or upload your PDF directly</span></div>
            <div style="display:flex; align-items:flex-start; gap:10px;"><span style="color:var(--free-outline); flex-shrink:0; margin-top:1px;">${ICONS.check}</span><span>You'll review every class before anything is saved</span></div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/**
 * Screen 24: Import — Reading Your Timetable (OCR Loading) (Section 4.9 & 6.2)
 */
export function renderOcrLoadingScreen(state) {
  const photo = state?.ui?.importedTimetablePhoto;
  const pdfBadge = renderPdfFileBadge(photo);
  const targetDesc = photo?.filename ? `"${escapeHtml(photo.filename)}"` : 'your timetable file';

  return `
    <div class="screen-scroll no-nav" data-screen-id="24">
      <div class="top-bar">
        <button type="button" class="back-btn" data-action="cancel-ocr-scan">Cancel</button>
      </div>

      <div style="padding:4px 16px 12px;">
        <h1 class="display-xl">Reading your timetable</h1>
        <p class="body-copy">Scanning ${targetDesc} for classes and free blocks…</p>
      </div>

      <div class="stack-gap">
        ${pdfBadge ? `<div class="screen-gutter">${pdfBadge}</div>` : ''}
        <div class="scan-card">
          <div class="scan-line"></div>
          <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px; opacity:0.65;" aria-hidden="true">
            <div style="height:44px; background:rgba(108,242,162,0.22); border:1px solid var(--free-bright); border-radius:10px; padding:6px; font-size:10px; color:var(--free-bright); font-weight:700;">MON</div>
            <div style="height:44px; background:rgba(255,255,255,0.08); border-radius:10px;"></div>
            <div style="height:44px; background:rgba(108,242,162,0.22); border:1px solid var(--free-bright); border-radius:10px; padding:6px; font-size:10px; color:var(--free-bright); font-weight:700;">WED</div>
            <div style="height:44px; background:rgba(255,255,255,0.08); border-radius:10px;"></div>
            <div style="height:44px; background:rgba(108,242,162,0.22); border:1px solid var(--free-bright); border-radius:10px; padding:6px; font-size:10px; color:var(--free-bright); font-weight:700;">FRI</div>
            <div style="height:44px; background:rgba(255,255,255,0.08); border-radius:10px;"></div>
          </div>
          <div style="margin-top:16px; display:flex; justify-content:space-between; align-items:center; font-size:12px;">
            <span style="color:var(--free-bright); font-weight:800;">● Detecting time blocks…</span>
            <span style="color:var(--muted-dark);">Extracting classes…</span>
          </div>
        </div>

        <div class="card card-pad">
          <div class="row" style="border:none;"><div class="sk-line w60"></div><div class="sk-pill"></div></div>
          <div class="row" style="border:none;"><div class="sk-line w80"></div><div class="sk-pill"></div></div>
          <div class="row" style="border:none;"><div class="sk-line w40"></div><div class="sk-pill"></div></div>
        </div>
      </div>
    </div>
  `;
}

/**
 * Screen 25: Import — Couldn't Read That File (OCR Error) (Section 6.2)
 */
export function renderOcrErrorScreen(state) {
  const errorCopy =
    state?.ui?.ocrError ||
    'The file was too blurry or cropped to find time blocks. Try a clearer screenshot or schedule PDF.';

  return `
    <div class="screen-scroll no-nav" data-screen-id="25">
      <div class="top-bar">
        <button type="button" class="back-btn" data-action="cancel-ocr-scan">Cancel</button>
      </div>

      <div class="stack-gap" style="margin-top:12px;">
        <div class="card card-pad" style="text-align:center;">
          <div class="dialog-icon-circle" style="background:var(--amber-soft); color:var(--amber-text);">${ICONS.alert}</div>
          <h1 class="dialog-title">Couldn't read that file</h1>
          <p class="dialog-copy" role="alert" data-bind="ocr-error-message">${escapeHtml(errorCopy)}</p>

          <div style="text-align:left; background:var(--app-bg); border-radius:14px; padding:12px 14px; margin-bottom:16px; font-size:12px; color:var(--busy-text);">
            <div style="margin-bottom:4px;">• Include day headers (Mon–Sat) and time column</div>
            <div>• Keep schedule PDFs under 3 MB or use a crisp portal screenshot</div>
          </div>

          <button type="button" class="btn-primary" style="margin-bottom:8px;" data-action="retake-timetable-photo">Try another file</button>
          <button type="button" class="btn-secondary" data-action="add-classes-manually-from-ocr">Add classes manually</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Screen 4: Import Timetable Review (Section 4.9, Section 6.2 & Addendum B §4)
 * - Saving requires zero flagged rows (button disabled while any row is flagged).
 * - Tapping amber row or "Check time" -> 9 (edit-import-row, returnTo 4; saving clears flag and returns to 4).
 */
export function renderOcrReviewScreen(state) {
  const drafts = state.ocrDrafts || [];
  const existingEntries = state.user?.entries || [];
  const hasExistingSchedule = existingEntries.length > 0;
  const strategy =
    state.ui?.ocrImportStrategy || (hasExistingSchedule && !state.session?.onboarding ? 'merge' : 'replace');
  const review = analyzeOcrDraftsForReview(drafts, existingEntries, strategy);
  const flaggedCount = review.flaggedCount;
  const canSave = review.canSave;
  const hasSunday = drafts.some((d) => Array.isArray(d.days) && d.days.includes(6));
  const previewDays = hasSunday ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 5];
  const totalSpan = DAY_WINDOW_END - DAY_WINDOW_START;
  const pdfBadge = renderPdfFileBadge(state?.ui?.importedTimetablePhoto);
  const truncationWarning =
    state?.ui?.ocrWarning ||
    (state?.ui?.ocrTruncated
      ? 'This timetable was very dense and hit the scan output limit. Review the detected classes and add any missing rows manually.'
      : '');

  return `
    <div class="screen-scroll no-nav" data-screen-id="4">
      <div class="top-bar">
        <button type="button" class="back-btn" data-action="retake-timetable-photo">Cancel</button>
        <span class="pill-free-soft">${drafts.length} FOUND · ${flaggedCount} TO CHECK</span>
      </div>

      <div style="padding:0 16px 8px;">
        <h1 class="display-xl">Review your timetable</h1>
        <p class="body-copy">${
          drafts.length > 0
            ? `Review the ${drafts.length} ${drafts.length === 1 ? 'class' : 'classes'} detected from your timetable. Tap any row to fix times, days, or rooms before saving.`
            : 'No classes detected yet. Upload another file or add classes manually.'
        }</p>
      </div>

      <div class="stack-gap">
        ${pdfBadge ? `<div class="screen-gutter">${pdfBadge}</div>` : ''}
        ${
          truncationWarning
            ? `
              <div
                class="card card-pad"
                style="background:var(--amber-soft); border:1.5px solid var(--amber); padding:12px 14px;"
                role="status"
                data-bind="ocr-truncation-warning"
              >
                <div class="row-title" style="color:var(--amber-text); font-size:13px;">Partial timetable scan</div>
                <div class="row-sub" style="color:var(--amber-text); margin-top:2px;">${escapeHtml(truncationWarning)}</div>
              </div>
            `
            : ''
        }
        ${
          review.overlaps.length > 0 || review.duplicates.length > 0
            ? `
              <div
                class="card card-pad"
                style="background:var(--amber-soft); border:1.5px solid var(--amber); padding:12px 14px;"
                role="status"
                data-bind="ocr-overlap-warning"
              >
                <div class="row-title" style="color:var(--amber-text); font-size:13px;">
                  ${
                    review.duplicates.length > 0 && review.overlaps.length > 0
                      ? `${review.overlaps.length} overlap(s) and ${review.duplicates.length} duplicate(s) detected`
                      : review.duplicates.length > 0
                      ? `${review.duplicates.length} duplicate ${review.duplicates.length === 1 ? 'entry' : 'entries'} detected`
                      : `${review.overlaps.length} overlapping ${review.overlaps.length === 1 ? 'class' : 'classes'} detected`
                  }
                </div>
                <div class="row-sub" style="color:var(--amber-text); margin-top:2px;">
                  Tap any row to adjust, or save anyway if the overlap is intentional.
                </div>
              </div>
            `
            : ''
        }

        <div class="card card-pad" style="padding:12px;">
          <div class="eyebrow" style="margin-bottom:8px;">DETECTED WEEK · ${hasSunday ? 'MON – SUN' : 'MON – SAT'}</div>
          <div style="display:grid; grid-template-columns:repeat(${previewDays.length}, 1fr); gap:6px; height:96px; background:var(--app-bg); padding:8px; border-radius:14px; position:relative;">
            ${previewDays
              .map((dayIdx) => {
                const dayDrafts = drafts.filter((d) => Array.isArray(d.days) && d.days.includes(dayIdx));
                return `
                  <div style="position:relative;">
                    ${dayDrafts
                      .map((d) => {
                        const s = Math.max(DAY_WINDOW_START, Math.min(DAY_WINDOW_END - 15, Number(d.start) || DAY_WINDOW_START));
                        const e = Math.max(s + 15, Math.min(DAY_WINDOW_END, Number(d.end) || s + 60));
                        const top = Math.max(0, Math.min(86, ((s - DAY_WINDOW_START) / totalSpan) * 100));
                        const height = Math.max(14, Math.min(100 - top, ((e - s) / totalSpan) * 100));
                        const isFlagged = Boolean(d.flag === 'check_time' || isOcrDraftInvalid(d));
                        const shortLabel = `${getCompactBlockLabel(d)}${isFlagged ? '?' : ''}`;
                        return `<div class="wk-block ${isFlagged ? 'amber' : 'busy'}" style="top:${top.toFixed(1)}%; height:${height.toFixed(1)}%; font-size:9px;">${escapeHtml(shortLabel)}</div>`;
                      })
                      .join('')}
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>

        <div class="card card-pad" style="padding:6px 14px;">
          ${drafts
            .map((d) => {
              const daysStr = (d.days || []).length > 0
                ? d.days.map((idx) => WEEKDAY_SHORT[idx]).join(' · ')
                : 'Day needed';
              const hasValidTimes =
                Number.isInteger(Number(d.start)) &&
                Number.isInteger(Number(d.end)) &&
                d.start !== null &&
                d.end !== null;
              const timeStr = d.isTba
                ? 'TBA'
                : hasValidTimes
                ? `${formatTime12(d.start).replace(' AM', '').replace(' PM', '')} – ${formatTime12(d.end)}`
                : 'Time needed';
              const isFlagged = Boolean(d.flag === 'check_time' || isOcrDraftInvalid(d));
              const reasonText = d.flagReason || (isOcrDraftInvalid(d) ? 'Missing or invalid required field' : 'Check time');

              if (isFlagged) {
                return `
                  <div
                    class="row"
                    style="background:var(--amber-soft); margin:4px 0; padding:6px 6px 6px 10px; border-radius:14px; border:1.5px solid var(--amber); gap:6px;"
                    data-ocr-row-id="${escapeHtml(d.id)}"
                  >
                    <button
                      type="button"
                      style="flex:1; min-width:0; min-height:44px; display:flex; align-items:center; gap:8px; background:none; border:none; padding:4px 0; text-align:left; cursor:pointer;"
                      data-action="edit-ocr-draft-row"
                      data-draft-id="${escapeHtml(d.id)}"
                    >
                      <div class="row-body">
                        <div class="row-title clamp-2" style="color:var(--amber-text);">${escapeHtml(d.short || d.title)}</div>
                        <div class="row-sub" style="color:var(--amber-text);">${escapeHtml(daysStr)} · ${escapeHtml(timeStr)}? · ${escapeHtml(reasonText)}</div>
                      </div>
                      <span class="pill-amber" style="flex-shrink:0;">Check</span>
                    </button>
                    <button
                      type="button"
                      class="icon-btn"
                      style="width:44px; height:44px; background:transparent; box-shadow:none; color:var(--amber-text); flex-shrink:0;"
                      aria-label="Remove ${escapeHtml(d.short || d.title)}"
                      data-action="delete-ocr-draft"
                      data-draft-id="${escapeHtml(d.id)}"
                    >${ICONS.trash}</button>
                  </div>
                `;
              }

              return `
                <div class="row" style="gap:6px; padding:6px 0;" data-ocr-row-id="${escapeHtml(d.id)}">
                  <button
                    type="button"
                    style="flex:1; min-width:0; min-height:44px; display:flex; align-items:center; gap:8px; background:none; border:none; padding:4px 0; text-align:left; cursor:pointer;"
                    data-action="edit-ocr-draft-row"
                    data-draft-id="${escapeHtml(d.id)}"
                  >
                    <div class="row-body">
                      <div class="row-title clamp-2">${escapeHtml(d.short || d.title)}</div>
                      <div class="row-sub">${escapeHtml(daysStr)} · ${escapeHtml(timeStr)}${
                        d.detail ? ` · ${escapeHtml(d.detail)}` : d.room ? ` · ${escapeHtml(d.room)}` : ''
                      }</div>
                    </div>
                    <span style="color:var(--free-outline); flex-shrink:0;">${ICONS.check}</span>
                  </button>
                  <button
                    type="button"
                    class="icon-btn"
                    style="width:44px; height:44px; background:transparent; box-shadow:none; color:var(--muted); flex-shrink:0;"
                    aria-label="Remove ${escapeHtml(d.short || d.title)}"
                    data-action="delete-ocr-draft"
                    data-draft-id="${escapeHtml(d.id)}"
                  >${ICONS.trash}</button>
                </div>
              `;
            })
            .join('')}
        </div>

        ${
          hasExistingSchedule
            ? `
              <div class="card card-pad" style="padding:12px 14px;" data-bind="ocr-import-strategy">
                <div class="eyebrow" style="margin-bottom:8px;">BEFORE SAVING (${existingEntries.length} EXISTING ${existingEntries.length === 1 ? 'CLASS' : 'CLASSES'})</div>
                <div class="theme-segmented" role="radiogroup" aria-label="Import save mode" style="grid-template-columns:repeat(2, 1fr);">
                  <button
                    type="button"
                    class="theme-seg-btn ${strategy === 'replace' ? 'active' : ''}"
                    role="radio"
                    aria-checked="${strategy === 'replace' ? 'true' : 'false'}"
                    data-action="set-ocr-import-strategy"
                    data-strategy="replace"
                  >Replace existing</button>
                  <button
                    type="button"
                    class="theme-seg-btn ${strategy === 'merge' ? 'active' : ''}"
                    role="radio"
                    aria-checked="${strategy === 'merge' ? 'true' : 'false'}"
                    data-action="set-ocr-import-strategy"
                    data-strategy="merge"
                  >Add to existing</button>
                </div>
              </div>
            `
            : ''
        }

        <div style="display:grid; grid-template-columns:1fr 1.6fr; gap:10px; margin-top:4px; padding:0 16px;">
          <button
            type="button"
            class="btn-secondary btn-auth-secondary"
            data-action="retake-timetable-photo"
          >Retake photo</button>
          <button
            type="button"
            class="btn-primary"
            data-action="save-ocr-timetable"
            ${!canSave ? 'disabled' : ''}
          >Save ${drafts.length} ${drafts.length === 1 ? 'class' : 'classes'}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Screen 29: Timetable Saved Success (Section 6.2)
 */
export function renderOcrSuccessScreen(state) {
  const currentNow = now();
  const entries = state.user?.entries || [];
  const count = entries.length;
  const hasSunday = entries.some((e) => e.day === 6 || (Array.isArray(e.days) && e.days.includes(6)));
  const dayRangeText = hasSunday ? 'Monday through Sunday' : 'Monday through Saturday';
  const aud = state.user?.privacyConfig?.globalAudience || 'friends';
  const privacyPill =
    aud === 'only_me' ? 'Only you' : aud === 'selected' ? 'Selected friends' : 'Shared with Friends';
  const ribbonSegments = buildSuccessRibbonSegments(entries, currentNow);
  const bestOverlap = selectBestWindowForMostPeople(state, currentNow);

  return `
    <div class="screen-scroll no-nav" data-screen-id="29">
      <div style="padding:36px 16px 20px; display:flex; flex-direction:column; align-items:center; text-align:center;">
        <div class="success-check">${ICONS.checkLarge}</div>
        <div class="eyebrow" style="color:var(--free-soft-text);">TIMETABLE SAVED</div>
        <h1 class="display-xl" style="margin:6px 0 8px;">Your week is ready</h1>
        <p class="body-copy" style="max-width:300px; margin-bottom:20px;">
          We saved ${count} ${count === 1 ? 'class' : 'classes'} and calculated your free windows for ${dayRangeText}.
        </p>

        <div class="card card-pad" style="width:100%; margin:0 0 20px; text-align:left;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
            <div>
              <div class="eyebrow">WEEKLY SUMMARY</div>
              <div class="row-title" style="font-size:16px;">${count} ${count === 1 ? 'class' : 'classes'} · ${escapeHtml(privacyPill)}</div>
            </div>
            <span class="pill-free-soft">${escapeHtml(privacyPill)}</span>
          </div>
          <div class="day-ribbon" aria-hidden="true">
            ${ribbonSegments
              .map(
                (seg) =>
                  `<div class="ribbon-seg ${seg.type}" style="width:${seg.widthPct.toFixed(1)}%;">${
                    seg.widthPct >= 12 ? `<span>${escapeHtml(seg.label)}</span>` : ''
                  }</div>`
              )
              .join('')}
          </div>
          <div style="font-size:12px; color:var(--free-soft-text); font-weight:700; margin-top:10px;">
            ${
              bestOverlap?.window?.formatted
                ? `Best overlap today: ${escapeHtml(bestOverlap.window.formatted)} · ${escapeHtml(bestOverlap.copy)}`
                : 'Ready to compare free windows with your friends'
            }
          </div>
        </div>

        <button type="button" class="btn-primary" style="margin-bottom:8px;" data-action="open-my-week-from-success">View my week</button>
        <button type="button" class="btn-secondary" data-action="back-to-now-from-success">Back to Now</button>
      </div>
    </div>
  `;
}
