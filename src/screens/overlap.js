/**
 * CNU Free — Screen 2 & State 36: Overlap (SPEC V2 §4.3, §6.4 + Addendum B §3, §6 + Addendum C §2, §3, §4)
 * - Reads 100% of derived state from selectOverlapViewData (memoized selector in src/store.js).
 * - Updates Francis column blocks, all overlap windows, best window, highlighted band,
 *   proposal conflict banner, and "Suggest [time] to [friends]" button label in place.
 * - If the previously selected window disappears, falls back to the new best window or no-overlap state.
 */

import { ICONS } from '../ui/icons.js';
import { escapeHtml } from '../ui/avatar.js';
import {
  now,
  getWeekDates,
  DAY_WINDOW_START,
  DAY_WINDOW_END,
  formatCompactRange,
  formatDurationLong
} from '../time.js';
import { selectOverlapViewData } from '../store.js';

export function renderOverlapScreen(state) {
  const currentNow = now();
  const data = selectOverlapViewData(state, currentNow);
  const {
    dayIndex,
    dayMeta,
    hasFriends,
    isSolo,
    participants,
    participantIds,
    overlapResult,
    windows,
    bestWindow,
    selectedWindow,
    columns,
    suggestButtonLabel,
    hasPrivateParticipant,
    firstPrivateParticipant,
    nextDayFallback,
    activeProposal
  } = data;

  const weekDates = data.weekDates || getWeekDates(currentNow);
  const nowPct = Math.max(0, Math.min(100, ((currentNow.minutes - DAY_WINDOW_START) / (DAY_WINDOW_END - DAY_WINDOW_START)) * 100));
  const activeWindow = selectedWindow || bestWindow;
  const addChipLabel = '+ Add friend';
  const totalFriendsCount = (state.friends || []).length;

  if (!hasFriends || totalFriendsCount === 0) {
    return `
      <div class="screen-scroll" data-screen-id="2">
        <div class="top-bar" style="padding-bottom:2px;">
          <span class="meta-label" data-bind="overlap-meta-label">${escapeHtml(`Compare schedules · ${dayMeta.label || dayMeta.short}${dayIndex === currentNow.dayIndex ? ` · ${currentNow.formattedTime}` : ''}`)}</span>
        </div>
        <div style="padding:0 16px 8px;">
          <h1 class="display-xl">Shared free time</h1>
        </div>

        <div class="stack-gap" style="margin-top:16px;">
          <div class="card card-pad empty-state-box" data-bind="overlap-empty-friends">
            <div class="empty-illus">${ICONS.overlap}</div>
            <h2 class="dialog-title">No friends to compare yet</h2>
            <p class="dialog-copy">Add classmates first so CNU Free can match your schedules and find shared vacant times together.</p>
            <div class="dialog-actions" style="width:100%;">
              <button type="button" class="btn-primary" data-action="open-find-friends">Find friends</button>
              <button type="button" class="btn-secondary btn-auth-secondary" data-action="share-invite-link">Share your invite link</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="screen-scroll" data-screen-id="${hasPrivateParticipant ? '36' : '2'}">
      <div class="top-bar" style="padding-bottom:2px;">
        <span class="meta-label" data-bind="overlap-meta-label">${escapeHtml(`Compare schedules · ${dayMeta.label || dayMeta.short}${dayIndex === currentNow.dayIndex ? ` · ${currentNow.formattedTime}` : ''}`)}</span>
      </div>
      <div style="padding:0 16px 8px;">
        <h1 class="display-xl">Shared free time</h1>
      </div>

      <!-- Interactive Person Chips (scrolls horizontally with fade affordance) -->
      <div class="chip-row-wrap">
        <div class="chip-row" role="group" aria-label="Selected participants" data-bind="overlap-participant-chips">
          ${participants
            .map((p) => {
              const isSelf = p.id === 'francis' || p.id === state.user.id;
              const isPrivate =
                !isSelf &&
                (p.shareLevel === 'none' ||
                  p.sharesWithViewer === 'none' ||
                  p.shareLevelToUser === 'private' ||
                  p.shareLevelToUser === 'none');
              return `
                <button
                  type="button"
                  class="chip ${isPrivate ? 'amber' : 'active'}"
                  data-action="toggle-overlap-chip"
                  data-person-id="${escapeHtml(p.id)}"
                  aria-pressed="true"
                >
                  <span class="avatar avatar-xs ${p.avatarClass}">${escapeHtml(p.shortInitial || p.initials)}</span>
                  ${escapeHtml(isSelf ? 'You' : p.firstName)}
                  ${isPrivate ? `<span style="display:inline-flex; transform:scale(0.8);">${ICONS.lock}</span>` : ''}
                  ${!isSelf ? '<span aria-hidden="true" style="opacity:0.75; margin-left:2px;">×</span>' : ''}
                </button>
              `;
            })
            .join('')}

          <button
            type="button"
            class="chip dashed"
            data-action="open-overlap-picker-sheet"
            data-bind="overlap-add-chip"
          >${escapeHtml(addChipLabel)}</button>
        </div>
      </div>

      <!-- 7-Day Selector Strip (Mon–Sun, accurate dates in sync with device) -->
      <div class="day-strip" role="tablist" aria-label="Select day of week" data-bind="overlap-day-strip">
        ${weekDates.map((d) => {
          const active = d.dayIndex === dayIndex;
          const isToday = d.dayIndex === currentNow.dayIndex;
          return `
            <button
              type="button"
              class="day-pill ${active ? 'active' : ''} ${isToday ? 'today' : ''}"
              data-action="set-overlap-day"
              data-day-index="${d.dayIndex}"
              aria-selected="${active}"
            >
              <span class="d-let">${d.letter}</span>
              <span class="d-num">${d.num}</span>
              <span class="d-dot" style="${isToday && !active ? 'background:var(--free-outline);' : ''}"></span>
            </button>
          `;
        }).join('')}
      </div>

      <div class="stack-gap">
        ${
          isSolo
            ? `
              <div class="card card-pad empty-state-box" data-bind="overlap-solo-prompt">
                <div class="empty-illus">${ICONS.users}</div>
                <h2 class="dialog-title">Pick at least one friend</h2>
                <p class="dialog-copy">Select one or more friends to compare schedules and discover overlapping free time.</p>
                <button type="button" class="btn-primary" data-action="open-overlap-picker-sheet">+ Add friend to compare</button>
              </div>
            `
            : `
        <!-- State 36: Amber Private Banner when a private friend is selected -->
        ${
          hasPrivateParticipant && firstPrivateParticipant
            ? `
              <div class="amber-banner" style="margin:0 16px;" role="region" aria-label="Private schedule notice" data-bind="overlap-private-banner">
                <div class="row" style="padding:0; border:none;">
                  <div class="avatar avatar-sm av-gold" style="color:#5C3A00;">${ICONS.lock}</div>
                  <div class="row-body">
                    <div class="row-title" style="color:var(--amber-text);">${escapeHtml(`Can't include ${firstPrivateParticipant.firstName}`)}</div>
                    <div class="row-sub" style="color:var(--amber-text);">${escapeHtml(`${firstPrivateParticipant.firstName}'s schedule is private`)}</div>
                  </div>
                </div>
                <button
                  type="button"
                  class="btn-primary"
                  style="min-height:44px; font-size:13px;"
                  data-action="request-schedule-access"
                  data-friend-id="${escapeHtml(firstPrivateParticipant.id)}"
                  ${firstPrivateParticipant.accessRequested ? 'disabled' : ''}
                >${escapeHtml(firstPrivateParticipant.accessRequested ? 'Requested' : `Ask ${firstPrivateParticipant.firstName} for access`)}</button>
              </div>
            `
            : ''
        }

        <!-- Proposal Status / Conflict Notice (V2 §4.3 & Addendum C §4) -->
        ${
          activeProposal
            ? `
              <div
                class="${activeProposal.conflict ? 'amber-banner' : 'card card-pad'}"
                style="margin:0 16px; padding:12px 14px;"
                data-bind="overlap-proposal-banner"
              >
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                  <div>
                    <div class="eyebrow" style="color:${activeProposal.conflict ? 'var(--amber-text)' : 'var(--free-soft-text)'};" data-bind="overlap-proposal-status">${escapeHtml(activeProposal.status || 'Suggested')}</div>
                    <div style="font-size:13px; font-weight:700; color:${activeProposal.conflict ? 'var(--amber-text)' : 'var(--ink)'};" data-bind="overlap-proposal-detail">${escapeHtml(
                      `${dayMeta.short} ${formatCompactRange(activeProposal.windowStart, activeProposal.windowEnd)}${
                        activeProposal.conflict ? ` · Overlaps ${activeProposal.conflictWith}` : ''
                      }`
                    )}</div>
                  </div>
                </div>
              </div>
            `
            : ''
        }

        <!-- Multi-Person Timeline Card (7A–9P, horizontally swipeable with fixed 36px time rail - Item 5) -->
        <div class="card card-pad" style="padding:12px;" data-bind="overlap-timeline-card">
          ${
            activeWindow && !hasPrivateParticipant
              ? `
                <div class="overlap-shared-banner">
                  <div class="overlap-shared-banner-left">
                    <span class="overlap-shared-tag">SHARED FREE</span>
                    <span class="overlap-shared-time clamp-1">${escapeHtml(activeWindow.formatted)}</span>
                  </div>
                  <span class="overlap-shared-dur">${escapeHtml(formatDurationLong(activeWindow.duration))}</span>
                </div>
              `
              : ''
          }

          <div style="display:flex; position:relative; overflow:hidden;">
            <!-- Fixed 36px Time Rail -->
            <div style="width:36px; flex-shrink:0; display:flex; flex-direction:column;">
              <div style="height:22px; margin-bottom:8px;"></div>
              <div style="position:relative; height:520px; font-size:10px; font-weight:700; color:var(--muted); display:flex; flex-direction:column; justify-content:space-between;">
                <span>7A</span><span>9A</span><span>11A</span><span>1P</span><span>3P</span><span>5P</span><span>7P</span><span>9P</span>
              </div>
            </div>

            <!-- Horizontally swipeable columns container -->
            <div class="overlap-columns-container" data-timeline-scroll="true" style="flex:1; min-width:0;">
              <div style="min-width:${Math.max(100, columns.length * 135)}px; width:100%;">
                <div style="display:grid; grid-template-columns:repeat(${columns.length}, 1fr); gap:6px; height:22px; margin-bottom:8px; text-align:center; font-size:11px; font-weight:800; color:var(--muted);" data-bind="overlap-col-headers">
                  ${columns
                    .map(
                      (col) =>
                        `<div class="clamp-1" data-key="col-hdr-${escapeHtml(col.personId)}" style="${col.isPrivate ? 'color:var(--amber-text);' : ''}">${escapeHtml(col.name)}</div>`
                    )
                    .join('')}
                </div>

                <div class="timeline-wrap" style="position:relative; height:520px; padding-left:0;">
                  <div class="timeline-canvas" style="display:grid; grid-template-columns:repeat(${columns.length}, 1fr); gap:6px; border-left:none;" data-bind="overlap-canvas">
                    <div class="tl-grid-line" data-key="gl-0" style="top:0%;"></div>
                    <div class="tl-grid-line" data-key="gl-1" style="top:14.28%;"></div>
                    <div class="tl-grid-line" data-key="gl-2" style="top:28.57%;"></div>
                    <div class="tl-grid-line" data-key="gl-3" style="top:42.85%;"></div>
                    <div class="tl-grid-line" data-key="gl-4" style="top:57.14%;"></div>
                    <div class="tl-grid-line" data-key="gl-5" style="top:71.42%;"></div>
                    <div class="tl-grid-line" data-key="gl-6" style="top:85.71%;"></div>
                    <div class="tl-grid-line" data-key="gl-7" style="top:100%;"></div>

                    ${columns.map((col) => renderColumnFromModel(col)).join('')}

                    ${
                      activeWindow && !hasPrivateParticipant
                        ? renderBestOverlapCallout(activeWindow, columns.length)
                        : ''
                    }

                    ${
                      dayIndex === currentNow.dayIndex &&
                      currentNow.minutes >= DAY_WINDOW_START &&
                      currentNow.minutes <= DAY_WINDOW_END
                        ? `
                          <div class="now-line" style="top:${nowPct.toFixed(1)}%; left:0; right:0; z-index:5;">
                            <span class="now-pill" style="margin-left:4px;">${escapeHtml(currentNow.formattedTime.replace(' AM', '').replace(' PM', ''))}</span>
                          </div>
                        `
                        : ''
                    }
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- All Shared Windows Selector (stacked selectable cards - Item 6) -->
        ${
          windows.length > 0 && !hasPrivateParticipant
            ? `
              <div class="window-picker-wrap" role="group" aria-label="All shared free windows" data-bind="overlap-windows-list">
                <div class="section-label" style="padding:0 0 6px;">SHARED FREE WINDOWS (${windows.length})</div>
                <div class="window-picker-grid">
                  ${windows
                    .map((w) => {
                      const isSelected =
                        activeWindow && w.start === activeWindow.start && w.end === activeWindow.end;
                      const isBest =
                        bestWindow && w.start === bestWindow.start && w.end === bestWindow.end;
                      return `
                        <button
                          type="button"
                          class="window-picker-card ${isSelected ? 'active' : ''}"
                          data-action="select-overlap-window"
                          data-key="win-${w.start}-${w.end}"
                          data-day-index="${dayIndex}"
                          data-window-start="${w.start}"
                          data-window-end="${w.end}"
                          aria-pressed="${isSelected ? 'true' : 'false'}"
                        >
                          <div class="window-picker-info">
                            <span class="window-picker-time">${escapeHtml(w.formatted)}</span>
                            <span class="window-picker-duration">· ${escapeHtml(formatDurationLong(w.duration))}</span>
                          </div>
                          ${isBest ? `<span class="pill-best">Best</span>` : ''}
                        </button>
                      `;
                    })
                    .join('')}
                </div>
              </div>
            `
            : ''
        }

        <!-- Bottom Summary Card: Best Window, Private Partial Window, or No-Overlap Fallback -->
        ${
          bestWindow
            ? hasPrivateParticipant
              ? `
                <div class="card card-pad overlap-private-card" style="border:1.5px solid var(--free-outline);" data-bind="overlap-summary-card">
                  <div class="eyebrow" style="color:var(--free-soft-text);" data-bind="overlap-best-window-eyebrow">${escapeHtml(
                    `Shared with ${
                      overlapResult.activeParticipants
                        .filter((p) => p.id !== 'francis' && p.id !== state.user.id)
                        .map((p) => p.firstName)
                        .join(' & ') || 'friends'
                    } only`
                  )}</div>
                  <div style="font-family:var(--font-display); font-size:18px; font-weight:800; color:var(--ink); margin:2px 0;" data-bind="overlap-best-window-title">${escapeHtml(`${dayMeta.short} ${bestWindow.formatted} · ${formatDurationLong(bestWindow.duration)}`)}</div>
                  <div class="row-sub" data-bind="overlap-best-window-sub">${escapeHtml(`Excludes ${firstPrivateParticipant?.firstName || 'private friend'} until they share their schedule`)}</div>
                </div>
              `
              : `
                <div class="card-dark" style="padding:14px 16px;" data-bind="overlap-summary-card">
                  <div style="display:flex; flex-direction:column; gap:12px;">
                    <div>
                      <div class="eyebrow" style="color:var(--free-bright);" data-bind="overlap-best-window-eyebrow">${escapeHtml(`Best window · ${formatDurationLong(bestWindow.duration)}`)}</div>
                      <div style="font-family:var(--font-display); font-size:19px; font-weight:800; color:#FFF; margin-top:2px;" data-bind="overlap-best-window-title">${escapeHtml(`${dayMeta.short} ${bestWindow.formatted}`)}</div>
                      <div style="font-size:12px; color:var(--muted-dark); margin-top:2px;" data-bind="overlap-best-window-sub">${escapeHtml(
                        `All ${overlapResult.activeParticipants.length} free${
                          windows.length > 1
                            ? ` · Also ${windows
                                .filter((w) => w.start !== bestWindow.start || w.end !== bestWindow.end)
                                .map((w) => formatCompactRange(w.start, w.end))
                                .join(', ')}`
                            : ''
                        }`
                      )}</div>
                    </div>
                    <button
                      type="button"
                      class="btn-mint overlap-suggest-btn"
                      data-action="suggest-overlap-window"
                      data-bind="overlap-suggest-btn"
                      data-window-start="${activeWindow.start}"
                      data-window-end="${activeWindow.end}"
                    >${escapeHtml(suggestButtonLabel)}</button>
                  </div>
                </div>
              `
            : `
              <div class="card card-pad" style="text-align:center; padding:18px 16px;" data-bind="overlap-summary-card">
                <div class="row-title" style="font-size:16px; margin-bottom:4px;" data-bind="overlap-best-window-title">${escapeHtml(`No shared free time on ${dayMeta.label || dayMeta.short}`)}</div>
                <div class="row-sub" style="margin-bottom:12px;" data-bind="overlap-best-window-sub">Everyone's classes conflict between 7:00 AM and 9:00 PM.</div>
                ${
                  nextDayFallback
                    ? `
                      <button
                        type="button"
                        class="chip active"
                        data-action="set-overlap-day"
                        data-day-index="${nextDayFallback.dayIndex}"
                        data-bind="overlap-fallback-btn"
                      >${escapeHtml(`Try ${nextDayFallback.dayLabel} (${formatCompactRange(nextDayFallback.bestWindow.start, nextDayFallback.bestWindow.end)}) →`)}</button>
                    `
                    : ''
                }
              </div>
            `
        }
            `
        }
      </div>
    </div>
  `;
}

function renderColumnFromModel(col) {
  if (col.isPrivate) {
    return `
      <div class="overlap-private-col" data-overlap-col="${escapeHtml(col.personId)}" data-key="col-${escapeHtml(col.personId)}">
        ${ICONS.lock}
        <span style="font-size:11px; font-weight:800;">Private</span>
      </div>
    `;
  }

  const freeHtml = col.freeBlocks
    .map(
      (f) => `
        <div class="tl-block free" data-key="${escapeHtml(f.id)}" style="top:${f.topPct.toFixed(1)}%; height:${f.heightPct.toFixed(1)}%; padding:4px 6px;">
          <span class="tl-title" style="font-size:10px;">Free</span>
        </div>
      `
    )
    .join('');

  const busyHtml = col.busyBlocks
    .map(
      (b) => `
        <div class="tl-block busy" data-key="busy-${escapeHtml(b.id)}" style="top:${b.topPct.toFixed(1)}%; height:${b.heightPct.toFixed(1)}%; padding:4px 6px;">
          <span class="tl-title clamp-1" style="font-size:10px; font-weight:700;">${escapeHtml(b.short || b.code || 'Busy')}</span>
        </div>
      `
    )
    .join('');

  return `<div data-overlap-col="${escapeHtml(col.personId)}" data-key="col-${escapeHtml(col.personId)}" style="position:relative; height:100%;">${freeHtml}${busyHtml}</div>`;
}

function renderBestOverlapCallout(windowObj, participantCount) {
  const canvasStart = DAY_WINDOW_START;
  const canvasSpan = DAY_WINDOW_END - DAY_WINDOW_START;
  const s = Math.max(canvasStart, windowObj.start);
  const end = Math.min(DAY_WINDOW_END, windowObj.end);
  if (end <= s) return '';
  const topPct = ((s - canvasStart) / canvasSpan) * 100;
  const heightPct = Math.max(8, ((end - s) / canvasSpan) * 100);

  return `
    <div
      class="overlap-highlight-band"
      data-bind="overlap-highlight-band"
      data-overlap-callout="true"
      data-window-start="${windowObj.start}"
      data-window-end="${windowObj.end}"
      style="top:${topPct.toFixed(1)}%; height:${heightPct.toFixed(1)}%;"
    >
      <div class="overlap-band-tag" data-bind="overlap-band-eyebrow">
        ALL ${participantCount} FREE · <span data-bind="overlap-band-time">${escapeHtml(windowObj.formatted)}</span>
      </div>
    </div>
  `;
}
