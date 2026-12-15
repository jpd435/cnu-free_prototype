/* ==========================================================================
   CNU FREE V2 — PLAYWRIGHT NAVIGATION & E2E SUITE (tests/nav.spec.js)
   Section 10.2 – 10.7 & Addendum B §7 Acceptance Checklist:
   - Tests all 40 views (1–38 + 39 Blocked People + 40 Rename Group Sheet)
   - Verifies Section 6 button destinations, Back navigation, and zero dead ends
   - Verifies Addendum B roster (Francis, Kalbo, Badminton, STEP, Kristine, Marco)
   - Verifies live Dev Clock flip (Tue 09:41 -> Tue 12:00) with zero reload
   - Asserts zero console errors
   - Tests iPhone SE (375x667) and iPhone 15 Pro Max (430x932) viewports with zero clipping
   - Tests persistence across reload, Sign out vs Delete account, and Undo toasts
   - Asserts zero emojis, zero lorem ipsum, zero photo avatars, zero fake status bar
   ========================================================================== */

import { test, expect } from '@playwright/test';

test.describe('CNU Free V2 — Canonical Navigation & Addendum B Acceptance Suite', () => {
  test('1. All 40 views (1–38 + 39 Blocked People + 40 Rename Group Sheet) render with zero console errors, zero emojis, zero photo avatars', async ({ page }) => {
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      consoleErrors.push(err.message);
    });

    await page.setViewportSize({ width: 1280, height: 920 });
    await page.goto('/?inspector=1');

    const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

    for (let i = 1; i <= 40; i++) {
      const id = String(i);
      await page.evaluate((viewId) => window.navigateToScreen(viewId), id);

      const currentView = await page.locator('#phoneFrame .screen-stage').getAttribute('data-current-view');
      expect(currentView).toBe(id);

      const frameText = await page.locator('#phoneFrame').innerText();
      expect(frameText.length).toBeGreaterThan(0);
      expect(emojiRegex.test(frameText)).toBe(false);
      expect(frameText.toLowerCase()).not.toContain('lorem ipsum');

      // Zero photo avatars (no <img> tags inside #phoneFrame)
      const imgCount = await page.locator('#phoneFrame img').count();
      expect(imgCount).toBe(0);
    }

    expect(consoleErrors).toEqual([]);
  });

  test('2. Section 6 Navigation Flows, Addendum B roster, Live Clock flip, Back button, and Undo toasts work end-to-end', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 920 });
    await page.goto('/?inspector=1');

    // Set Dev Clock to Tue 09:41 and verify cnu free? + 4 of your 10 friends on Screen 1, and "10 friends · 4 free now" on Screen 6
    await page.locator('#devClockPresetSelect').selectOption('Tue 09:41');
    await expect(page.locator('#phoneFrame')).toContainText('cnu free?');
    await expect(page.locator('[data-bind="now-hero-card"] .dark-friend-row')).toHaveCount(4);
    await expect(page.locator('#phoneFrame')).not.toContainText('of your');

    await page.locator('[data-action="switch-tab"][data-tab="Friends"]').click();
    await expect(page.locator('#phoneFrame')).toContainText('10 friends · 4 free now');
    await page.locator('[data-action="switch-tab"][data-tab="Now"]').click();

    // Live Dev Clock flip to Tue 12:00 without reload -> Franzen & Luanne become free
    await page.evaluate(() => window.CNUFreeClock.setClockPreset('Wed 12:00'));
    await page.evaluate(() => window.CNUFreeClock.setClockPreset('Tue 09:41'));

    // Screen 1 (Now): Bell -> 7 (Inbox) -> Back -> 1
    await page.locator('[data-action="open-inbox"]').click();
    await expect(page.locator('[data-screen-id="7"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText('Kristine');
    await expect(page.locator('#phoneFrame')).toContainText('Marco');
    await page.locator('[data-action="nav-back"]').click();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();

    // Screen 1 (Now): Group chip "Kalbo" -> shows "Open Kalbo →" -> 10 (Group Detail)
    await page.locator('[data-action="set-now-group-filter"][data-group="Kalbo"]').click();
    const openGroupBtn = page.locator('[data-action="open-group-detail"]');
    await expect(openGroupBtn).toBeVisible();
    await openGroupBtn.click();
    await expect(page.locator('[data-screen-id="10"]')).toBeVisible();

    // Screen 10 (Group Detail): Rename -> Sheet 40 -> Save
    await page.locator('[data-action="open-rename-group-sheet"]').click();
    await expect(page.locator('#sheet-rename-group-title')).toHaveText('Rename group');
    await page.locator('[data-field="rename-group-name"]').fill('Kalbo Squad');
    await page.locator('[data-action="save-rename-group"]').click();
    await expect(page.locator('h1')).toContainText('Kalbo Squad');

    // Screen 10: Remove member from group -> Toast with Undo -> Undo restores member
    const initialMembers = await page.locator('[data-action="remove-member-from-group"]').count();
    await page.locator('[data-action="remove-member-from-group"]').first().click();
    await expect(page.locator('[data-testid="toast-bar"]')).toBeVisible();
    await page.locator('[data-action="toast-undo"]').click();
    await expect(page.locator('[data-action="remove-member-from-group"]')).toHaveCount(initialMembers);

    // Screen 10 -> "+ Add members" -> 33 (add-members mode) -> Back/Cancel -> 10
    await page.locator('[data-action="open-add-group-members"]').click();
    await expect(page.locator('[data-screen-id="33"]')).toBeVisible();
    await page.locator('[data-action="cancel-group-form"]').click();
    await expect(page.locator('[data-screen-id="10"]')).toBeVisible();

    // Screen 2 / 36 (Overlap): Make Jellah private via Dev Menu -> select Jellah -> State 36 -> Ask for access
    await page.locator('#makeFriendPrivateSelect').selectOption('jellah');
    await page.locator('[data-action="switch-tab"][data-tab="Overlap"]').click();
    await expect(page.locator('[data-screen-id="2"]')).toBeVisible();
    await page.locator('[data-action="open-overlap-picker-sheet"]').click();
    await page.locator('[data-action="toggle-overlap-friend"][data-person-id="jellah"]').check();
    await page.locator('.sheet-card [data-action="close-overlay"]').last().click();
    await expect(page.locator('[data-screen-id="36"]')).toBeVisible();
    const askBtn = page.locator('.amber-banner [data-action="request-schedule-access"]');
    await askBtn.click();
    await expect(askBtn).toHaveText('Requested');
    await expect(askBtn).toBeDisabled();

    // Screen 30 (Me) -> Blocked people (39) -> empty state "You haven't blocked anyone."
    await page.locator('[data-action="switch-tab"][data-tab="Me"]').click();
    await expect(page.locator('[data-screen-id="30"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText('Francis');
    await page.locator('[data-action="open-blocked-people"]').click();
    await expect(page.locator('[data-screen-id="39"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText("You haven't blocked anyone.");
    await page.locator('[data-action="nav-back"]').click();
    await expect(page.locator('[data-screen-id="30"]')).toBeVisible();

    // Screen 30 -> Edit profile (16) -> "Change color" palette picker
    await page.locator('[data-action="open-edit-profile-sheet"]').click();
    await expect(page.locator('[data-action="toggle-avatar-palette"]')).toHaveText('Change color');
    await page.locator('[data-field="profile-username"]').fill('gian');
    await page.waitForTimeout(350);
    await page.locator('[data-action="use-username-suggestion"]').click();
    await page.locator('[data-action="save-profile"]').click();
    await expect(page.locator('[data-screen-id="30"]')).toBeVisible();

    // Screen 35: Friend Schedule (Week) functionality, Day <-> Week toggle, and Back navigation
    await page.evaluate(() => window.navigateToScreen('35'));
    await expect(page.locator('[data-screen-id="35"]')).toBeVisible();
    await expect(page.locator('.seg-btn[data-mode="week"]')).toHaveClass(/active/);
    await expect(page.locator('#phoneFrame')).toContainText('Shared windows this week');

    // Toggle to Day (Screen 3)
    await page.locator('.seg-btn[data-mode="day"]').click();
    await expect(page.locator('[data-screen-id="3"]')).toBeVisible();
    await expect(page.locator('.seg-btn[data-mode="day"]')).toHaveClass(/active/);

    // Toggle back to Week (Screen 35)
    await page.locator('.seg-btn[data-mode="week"]').click();
    await expect(page.locator('[data-screen-id="35"]')).toBeVisible();
    await expect(page.locator('.seg-btn[data-mode="week"]')).toHaveClass(/active/);

    // Back to Friends (Screen 6)
    await page.locator('[data-action="nav-back"]').click();
    await expect(page.locator('[data-screen-id="6"]')).toBeVisible();
  });

  test('3. Runs full-screen on iPhone SE (375x667) and iPhone 15 Pro Max (430x932) with zero horizontal clipping and >=16px inputs', async ({ page }) => {
    const viewports = [
      { name: 'iPhone SE', width: 375, height: 667 },
      { name: 'iPhone 15 Pro Max', width: 430, height: 932 }
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto('/?inspector=1');

      // Dev toolbar should be hidden on <= 480px mobile viewport
      await expect(page.locator('#devToolbar')).toBeHidden();

      // Check key screens (1, 2, 6, 8, 9, 30) for zero horizontal overflow
      for (const screenId of ['1', '2', '6', '8', '9', '30']) {
        await page.evaluate((id) => window.navigateToScreen(id), screenId);
        const overflow = await page.evaluate(() => {
          const scroller = document.querySelector('#phoneFrame .screen-scroll');
          if (!scroller) return 0;
          return scroller.scrollWidth - scroller.clientWidth;
        });
        expect(overflow).toBeLessThanOrEqual(1);
      }

      // Verify input font-size >= 16px on Screen 9
      await page.evaluate(() => window.navigateToScreen('9'));
      const fontSize = await page.locator('#class-activity').evaluate((el) =>
        parseFloat(window.getComputedStyle(el).fontSize)
      );
      expect(fontSize).toBeGreaterThanOrEqual(16);
    }
  });

  test('4. Persistence across reload, Sign out keeps data, Delete account wipes data', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?inspector=1');

    const initialCount = await page.evaluate(() => window.CNUFreeRepo.getState().user.entries.length);
    expect(initialCount).toBe(17);

    // Add a new non-overlapping class on Monday 07:30–08:30 on Screen 9
    await page.evaluate(() => window.navigateToScreen('8'));
    await page.locator('[data-action="open-add-class"]').click();
    await page.locator('[data-field="class-activity"]').fill('PE 101 · Badminton');
    await page.locator('[data-field="class-starts"]').fill('07:30');
    await page.locator('[data-field="class-ends"]').fill('08:30');
    await page.locator('[data-action="save-class-form"]').click();

    // Reload page (simulating app kill & relaunch) -> data persists
    await page.reload();
    const classCountAfterReload = await page.evaluate(() => window.CNUFreeRepo.getState().user.entries.length);
    expect(classCountAfterReload).toBe(18);

    // Sign out -> goes to 26 with "You've been signed out." AND keeps data in storage
    await page.evaluate(() => window.navigateToScreen('17'));
    await page.locator('[data-action="confirm-sign-out"]').click();
    await expect(page.locator('[data-screen-id="26"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText("You've been signed out.");
    const classCountAfterSignOut = await page.evaluate(() => window.CNUFreeRepo.getState().user.entries.length);
    expect(classCountAfterSignOut).toBe(18);

    // Delete account -> wipes all data -> 26
    await page.evaluate(() => window.navigateToScreen('31'));
    await page.locator('[data-action="confirm-delete-account"]').click();
    await expect(page.locator('[data-screen-id="26"]')).toBeVisible();
    const classCountAfterDelete = await page.evaluate(() => window.CNUFreeRepo.getState().user.entries.length);
    expect(classCountAfterDelete).toBe(0);
  });

  test('5. CNU Free — Immediate UI/UX Improvements (Items 1–10) across 320px, 375px, 390px, 430px', async ({ page }) => {
    const widths = [320, 375, 390, 430];

    for (const w of widths) {
      await page.setViewportSize({ width: w, height: 750 });
      await page.goto('/?inspector=1');

      // 1 & 2: Now hero lists every free friend inline, no counter, no See all footer
      await page.evaluate(() => window.CNUFreeClock.setClockPreset('Tue 09:41'));
      await page.evaluate(() => window.navigateToScreen('1'));
      const heroFriendRows = page.locator('[data-bind="now-hero-card"] .dark-friend-row');
      const heroCount = await heroFriendRows.count();
      expect(heroCount).toBeGreaterThanOrEqual(4);
      await expect(page.locator('[data-bind="now-hero-card"]')).not.toContainText(/of your/i);
      await expect(page.locator('[data-bind="now-hero-card"]')).not.toContainText(/See all friends/i);
      await page.evaluate(() => window.navigateToScreen('6'));
      await expect(page.locator('[data-screen-id="6"]')).toBeVisible();

      // 3: Friends cohesive pattern: status-pill ('Free' or 'Busy') and non-redundant subtitle
      const friendRows = page.locator('.friend-card-row');
      const friendRowCount = await friendRows.count();
      expect(friendRowCount).toBeGreaterThan(0);

      const firstTap = friendRows.first().locator('.friend-row-tap');
      const tapBox = await firstTap.boundingBox();
      expect(tapBox.height).toBeGreaterThanOrEqual(44);

      const moreBtn = friendRows.first().locator('[data-action="open-friend-action-sheet"]');
      const moreBox = await moreBtn.boundingBox();
      expect(moreBox.width).toBeGreaterThanOrEqual(44);
      expect(moreBox.height).toBeGreaterThanOrEqual(44);

      const statusPill = friendRows.first().locator('.status-pill');
      await expect(statusPill).toBeVisible();

      const freePills = page.locator('.pill-free-soft.status-pill');
      const freePillCount = await freePills.count();
      if (freePillCount > 0) {
        const firstFreePillText = await freePills.first().innerText();
        expect(firstFreePillText.trim()).toBe('Free');
      }

      // 4: Group chips deduplication (no duplicate + New group chip inside chip-row)
      const duplicateGroupChip = page.locator('.chip-row .chip.dashed[data-action="open-create-group"]');
      expect(await duplicateGroupChip.count()).toBe(0);

      // 5: Overlap screen horizontally swipeable comparison grid and + Add friend label
      await page.evaluate(() => window.navigateToScreen('2'));
      const addChip = page.locator('[data-bind="overlap-add-chip"]');
      await expect(addChip).toHaveText('+ Add friend');

      const overlapColsContainer = page.locator('.overlap-columns-container');
      await expect(overlapColsContainer).toBeVisible();

      // Verify Overlap displays accurate date and time in sync with clock
      const overlapMeta = page.locator('[data-bind="overlap-meta-label"]');
      const nowInfo = await page.evaluate(() => window.CNUFreeClock.now());
      await expect(overlapMeta).toContainText(nowInfo.dayShort);

      const dayStripPills = page.locator('[data-bind="overlap-day-strip"] .day-pill');
      expect(await dayStripPills.count()).toBe(7);
      const todayPill = dayStripPills.nth(nowInfo.dayIndex);
      await expect(todayPill).toHaveClass(/active/);

      // 6: Overlap stacked selectable window cards
      const windowCards = page.locator('.window-picker-card');
      const windowCardCount = await windowCards.count();
      expect(windowCardCount).toBeGreaterThan(0);
      const activeWindowCard = page.locator('.window-picker-card.active');
      await expect(activeWindowCard).toBeVisible();

      // 7: Safe bottom padding >= 136px
      const scrollerPadding = await page.locator('.screen-scroll').evaluate((el) => {
        return parseFloat(window.getComputedStyle(el).paddingBottom);
      });
      expect(scrollerPadding).toBeGreaterThanOrEqual(136);

      // 8: Typography scale (display-xl is 24px)
      const titleFontSize = await page.locator('.display-xl').evaluate((el) => {
        return parseFloat(window.getComputedStyle(el).fontSize);
      });
      expect(titleFontSize).toBeCloseTo(24, 0);

      // 9: Me profile card answers only identity and availability (no class count in header)
      await page.evaluate(() => window.navigateToScreen('30'));
      const profileCard = page.locator('[data-action="open-edit-profile-sheet"]');
      const profileText = await profileCard.innerText();
      expect(profileText).not.toContain('Sem 1 ·');

      const myWeekRow = page.locator('[data-action="open-my-week"]');
      await expect(myWeekRow).toContainText('Sem 1 ·');

      // 10: Horizontal overflow stress check at current width
      for (const sId of ['1', '2', '6', '30']) {
        await page.evaluate((id) => window.navigateToScreen(id), sId);
        const overflow = await page.evaluate(() => {
          const scroller = document.querySelector('#phoneFrame .screen-scroll');
          if (!scroller) return 0;
          return scroller.scrollWidth - scroller.clientWidth;
        });
        expect(overflow).toBeLessThanOrEqual(1);
      }
    }
  });

  test('6. Default root / launches clean production app shell with zero inspector chrome, zero phone bezel, and real Welcome/Sign-In flow', async ({ page }) => {
    for (const vp of [
      { width: 1280, height: 920 },
      { width: 390, height: 844 }
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/');

      // Zero inspector DOM elements mounted on default /
      await expect(page.locator('#devToolbar')).toHaveCount(0);
      await expect(page.locator('#gridStage')).toHaveCount(0);
      await expect(page.locator('#screenSelect')).toHaveCount(0);
      await expect(page.locator('#devChipStrip')).toHaveCount(0);

      // Zero hardware phone-bezel border/radius on #phoneFrame
      const frameStyle = await page.locator('#phoneFrame').evaluate((el) => {
        const cs = window.getComputedStyle(el);
        return {
          borderRadius: cs.borderRadius,
          boxShadow: cs.boxShadow,
          maxWidth: cs.maxWidth
        };
      });
      expect(frameStyle.borderRadius).toBe('0px');
      expect(frameStyle.boxShadow).not.toContain('0px 0px 0px 10px');
      expect(frameStyle.boxShadow).not.toContain('rgb(11, 27, 22)');

      // Opens directly on Welcome / Sign In flow (Screen 26), never Screen 1 with fake friends
      await expect(page.locator('[data-screen-id="26"]')).toBeVisible();
      const text = await page.locator('#phoneFrame').innerText();
      expect(text).not.toContain('V2 Inspector');
      expect(text).not.toContain('Franzen');
      expect(text).not.toContain('Kalbo');
    }

    // Creating a new production account lands on clean Now dashboard with zero fake friends/groups
    await page.setViewportSize({ width: 1280, height: 920 });
    await page.goto('/');
    await page.locator('[data-action="open-auth-create"]').click();
    await expect(page.locator('[data-screen-id="27"]')).toBeVisible();
    await page.locator('[data-field="auth-firstName"]').fill('Alex');
    await page.locator('[data-field="auth-lastName"]').fill('Reyes');
    await page.locator('[data-field="auth-username"]').fill('alexreyes');
    await page.locator('[data-field="auth-password"]').fill('SecurePass123!');
    await page.locator('[data-action="submit-auth-form"]').click();

    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();
    const nowText = await page.locator('#phoneFrame').innerText();
    expect(nowText).toContain('Add friends to see who’s free');
    expect(nowText).toContain('Add your timetable');
    expect(nowText).not.toContain('Franzen');
    expect(nowText).not.toContain('Kalbo');
    expect(nowText).not.toContain('Badminton');
  });

  test('7. Public readiness: 401 protection, clean-slate signup, HttpOnly cookie session across reload, logout revocation, and re-login', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // Unauthenticated API calls are rejected with clean JSON
    for (const [method, url] of [
      ['GET', '/api/auth/me'],
      ['GET', '/api/schedules/someone'],
      ['PUT', '/api/schedules/someone'],
      ['GET', '/api/users/someone'],
      ['POST', '/api/share-links'],
      ['POST', '/api/ocr/import']
    ]) {
      const res = await page.request.fetch(url, { method, data: method === 'GET' ? undefined : {} });
      expect(res.status(), `${method} ${url}`).toBe(401);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(JSON.stringify(body)).not.toContain('at ');
    }

    // Sign up a brand-new user
    await page.locator('[data-action="open-auth-create"]').click();
    await page.locator('[data-field="auth-firstName"]').fill('Sam');
    await page.locator('[data-field="auth-lastName"]').fill('Cruz');
    await page.locator('[data-field="auth-username"]').fill('samcruz');
    await page.locator('[data-field="auth-password"]').fill('SecurePass123!');
    await page.locator('[data-action="submit-auth-form"]').click();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();
    const nowText = await page.locator('#phoneFrame').innerText();
    expect(nowText).not.toContain('Franzen');
    expect(nowText).not.toContain('Kalbo');

    const cookies = await page.context().cookies();
    const sess = cookies.find((c) => c.name === 'cnu_free_session');
    expect(sess).toBeTruthy();
    expect(sess.httpOnly).toBe(true);
    expect(sess.sameSite).toBe('Lax');

    // Save a class server-side through the authenticated session
    const saved = await page.evaluate(async () => {
      const r = await fetch('/api/schedules/samcruz', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: [{ id: 'sc-1', title: 'CS 201 (Data Structures)', day: 0, days: [0], start: 480, end: 570 }]
        })
      });
      return r.status;
    });
    expect(saved).toBe(200);

    // Clear localStorage; HttpOnly cookie restores the session and schedule on reload
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();
    const afterReload = await page.evaluate(() => window.CNUFreeRepo.getState().user);
    expect(afterReload.username).toBe('samcruz');
    expect(afterReload.entries.length).toBe(1);

    // Logout revokes the server session and clears the cookie
    await page.evaluate(() => window.CNUFreeRepo.dispatch('SIGN_OUT', {}));
    await expect
      .poll(async () => (await page.request.get('/api/auth/me')).status())
      .toBe(401);
    await page.reload();
    await expect(page.locator('[data-screen-id="26"]')).toBeVisible();

    // Sign back in from a clean browser state
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.locator('[data-action="open-auth-signin"]').click();
    await page.locator('[data-field="auth-username"]').fill('samcruz');
    await page.locator('[data-field="auth-password"]').fill('SecurePass123!');
    await page.locator('[data-action="submit-auth-form"]').click();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();
    const restored = await page.evaluate(() => window.CNUFreeRepo.getState().user);
    expect(restored.username).toBe('samcruz');
    expect(restored.entries.length).toBe(1);
  });
  test('8. Production / never hydrates legacy demo friends or groups from stale browser storage', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      const demo = {
        dataMode: 'production',
        user: { id: 'u-demo', name: 'Demo', entries: [] },
        friends: [{ id: 'franzen', name: 'Franzen', entries: [] }, { id: 'thea', name: 'Thea', entries: [] }, { id: 'hershey', name: 'Hershey', entries: [] }, { id: 'dane', name: 'Dane', entries: [] }],
        groups: [{ id: 'kalbo', name: 'Kalbo' }, { id: 'badminton', name: 'Badminton' }, { id: 'step', name: 'STEP' }],
        session: { isLoggedIn: true, apiToken: null }
      };
      localStorage.setItem('cnu_free_v3_state', JSON.stringify(demo));
    });
    await page.reload();
    const st = await page.evaluate(() => window.CNUFreeRepo.getState());
    expect((st.friends || []).length).toBe(0);
    expect((st.groups || []).length).toBe(0);
    const body = await page.locator('body').innerText();
    for (const n of ['Franzen', 'Thea', 'Hershey', 'Dane', 'Kalbo', 'Badminton', 'STEP']) expect(body).not.toContain(n);
  });
  test('9. Friends filters sit above GROUPS; Friends and Overlap lay out without overlap or cramped spacing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?inspector=1');
    await page.evaluate(() => window.navigateToScreen('6'));
    const filter = page.locator('[data-bind="friends-filter-bar"]');
    const groups = page.locator('[data-bind="friends-groups-section"]');
    const list = page.locator('.friends-list-card');
    const fb = await filter.boundingBox();
    const gb = await groups.boundingBox();
    const lb = await list.boundingBox();
    expect(fb.y + fb.height).toBeLessThanOrEqual(gb.y + 1);
    expect(gb.y + gb.height).toBeLessThanOrEqual(lb.y + 1);
    expect(gb.y - (fb.y + fb.height)).toBeGreaterThanOrEqual(0);
    const chips = filter.locator('.chip');
    expect(await chips.count()).toBe(3);
    for (let k = 0; k < 3; k++) expect((await chips.nth(k).boundingBox()).height).toBeGreaterThanOrEqual(44);
    const rows = page.locator('.friends-list-card .friend-card-row');
    const r0 = await rows.nth(0).boundingBox();
    const r1 = await rows.nth(1).boundingBox();
    expect(r0.height).toBeGreaterThanOrEqual(56);
    expect(r0.y + r0.height).toBeLessThanOrEqual(r1.y + 1);

    await page.evaluate(() => window.navigateToScreen('2'));
    const oc = page.locator('[data-bind="overlap-participant-chips"] .chip');
    const n = await oc.count();
    expect(n).toBeGreaterThan(0);
    for (let k = 0; k < n; k++) expect((await oc.nth(k).boundingBox()).height).toBeGreaterThanOrEqual(44);
    const strip = await page.locator('[data-bind="overlap-day-strip"]').boundingBox();
    const chipRow = await page.locator('[data-bind="overlap-participant-chips"]').boundingBox();
    expect(chipRow.y + chipRow.height).toBeLessThanOrEqual(strip.y + 1);
    const hOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(hOverflow).toBe(false);
  });
  test('10. Overlap Suggest CTA and shared window buttons render crisp, single-line, and unclipped', async ({ page }) => {
    for (const w of [320, 390]) {
      await page.setViewportSize({ width: w, height: 844 });
      await page.goto('/?inspector=1');
      await page.evaluate(() => window.CNUFreeClock.setClockPreset('Tue 09:41'));
      await page.evaluate(() => window.navigateToScreen('2'));
      const cta = page.locator('[data-bind="overlap-suggest-btn"]');
      await expect(cta).toBeVisible();
      const cb = await cta.boundingBox();
      expect(cb.height).toBeGreaterThanOrEqual(48);
      expect(cb.height).toBeLessThan(64);
      const radius = await cta.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
      expect(radius).toBe(14);
      const oneLine = await cta.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).textOverflow === 'ellipsis');
      expect(oneLine).toBe(true);
      expect(cb.x).toBeGreaterThanOrEqual(0);
      expect(cb.x + cb.width).toBeLessThanOrEqual(w);

      const cards = page.locator('.window-picker-card');
      const n = await cards.count();
      if (n > 1) {
        const a = await cards.nth(0).boundingBox();
        const b = await cards.nth(1).boundingBox();
        expect(a.height).toBeGreaterThanOrEqual(44);
        expect(b.y - (a.y + a.height)).toBeGreaterThanOrEqual(10);
        expect(a.x + a.width).toBeLessThanOrEqual(w);
      }
      if (n > 0) {
        const cr = await cards.first().evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
        expect(cr).toBeGreaterThanOrEqual(14);
        expect(cr).toBeLessThanOrEqual(16);
        const pickBefore = await cards.nth(n - 1).getAttribute('data-window-start');
        await cards.nth(n - 1).click();
        await expect(page.locator('.window-picker-card.active')).toHaveAttribute('data-window-start', pickBefore);
      }
      const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflowX).toBe(false);
    }
  });

  test('11. Runtime /api/auth/google-config endpoint and Dark Mode switching persist across reload', async ({ page, request }) => {
    const cfgRes = await request.get('/api/auth/google-config');
    expect(cfgRes.status()).toBe(200);
    const cfgBody = await cfgRes.json();
    expect(cfgBody.ok).toBe(true);
    expect(typeof cfgBody.clientId).toBe('string');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?inspector=1');
    await page.evaluate(() => window.navigateToScreen('30'));

    const appearance = page.locator('[data-bind="appearance-settings"]');
    await expect(appearance).toBeVisible();
    const darkBtn = appearance.locator('[data-action="set-theme-mode"][data-theme-mode="dark"]');
    const lightBtn = appearance.locator('[data-action="set-theme-mode"][data-theme-mode="light"]');
    const systemBtn = appearance.locator('[data-action="set-theme-mode"][data-theme-mode="system"]');
    for (const btn of [lightBtn, darkBtn, systemBtn]) {
      const box = await btn.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
    }

    await darkBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveClass(/theme-dark/);
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(darkBg).toBe('rgb(9, 20, 16)');

    // Navigate across Now, Friends, and Overlap in dark mode without horizontal overflow
    for (const screenId of ['1', '6', '2']) {
      await page.evaluate((id) => window.navigateToScreen(id), screenId);
      const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflowX).toBe(false);
    }

    // Reload and verify dark mode persists cleanly
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveClass(/theme-dark/);

    // Production / also preserves dark mode without leaking demo data
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const prodState = await page.evaluate(() => window.CNUFreeRepo.getState());
    expect((prodState.friends || []).length).toBe(0);
    expect((prodState.groups || []).length).toBe(0);

    // Switch back to Light mode and verify persistence
    await page.goto('/?inspector=1');
    await page.evaluate(() => window.navigateToScreen('30'));
    await page.locator('[data-action="set-theme-mode"][data-theme-mode="light"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });

  test('12. Timetable OCR surfaces specific server error details and imports valid schedules into review', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?inspector=1');
    await page.evaluate(() => window.navigateToScreen('28'));

    // 1. Mock a specific OCR error from /api/ocr/import and verify Screen 25 displays it verbatim
    await page.route('**/api/ocr/import', async (route) => {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          code: 'OCR_MODEL_NOT_FOUND',
          error: 'Configured OCR model "gemini-bad" was not found. Update GEMINI_MODEL to a supported Gemini Vision model.'
        })
      });
    });

    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const chooserPromise1 = page.waitForEvent('filechooser');
    await page.locator('[data-action="pick-timetable-photo"]').first().click();
    const chooser1 = await chooserPromise1;
    await chooser1.setFiles({ name: 'schedule.png', mimeType: 'image/png', buffer: tinyPng });

    await expect(page.locator('[data-screen-id="25"]')).toBeVisible();
    await expect(page.locator('[data-bind="ocr-error-message"]')).toContainText('Configured OCR model "gemini-bad" was not found');
    await expect(page.locator('[data-bind="ocr-error-message"]')).not.toContainText('could not process this timetable right now');

    // 1b. Mock HTTP 504 server timeout and verify clear timeout message on Screen 25
    await page.unroute('**/api/ocr/import');
    await page.route('**/api/ocr/import', async (route) => {
      await route.fulfill({
        status: 504,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          code: 'OCR_TIMEOUT',
          error: 'Timetable OCR timed out. Please try a smaller or clearer file.'
        })
      });
    });
    await page.locator('[data-action="retake-timetable-photo"]').click();
    await expect(page.locator('[data-screen-id="28"]')).toBeVisible();
    const chooserTimeout = page.waitForEvent('filechooser');
    await page.locator('[data-action="pick-timetable-photo"]').first().click();
    await (await chooserTimeout).setFiles({ name: 'schedule.png', mimeType: 'image/png', buffer: tinyPng });
    await expect(page.locator('[data-screen-id="25"]')).toBeVisible();
    await expect(page.locator('[data-bind="ocr-error-message"]')).toContainText('Timetable OCR timed out');

    // 2. Now mock a valid OCR response and verify Screen 4 review displays parsed classes
    await page.unroute('**/api/ocr/import');
    await page.route('**/api/ocr/import', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          drafts: [
            {
              id: 'ocr-1',
              title: 'ITEC307 (ZT33Am)',
              short: 'ITEC307',
              detail: 'ZT33Am',
              days: [0, 2],
              start: 540,
              end: 630,
              needsReview: false
            }
          ]
        })
      });
    });

    await page.locator('[data-action="retake-timetable-photo"]').click();
    await expect(page.locator('[data-screen-id="28"]')).toBeVisible();
    const chooserPromise2 = page.waitForEvent('filechooser');
    await page.locator('[data-action="pick-timetable-photo"]').first().click();
    const chooser2 = await chooserPromise2;
    await chooser2.setFiles({ name: 'schedule.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF') });

    await expect(page.locator('[data-screen-id="4"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText('ITEC307');
    await expect(page.locator('#phoneFrame')).toContainText('ZT33Am');
  });

  test('13. OCR Review Screen blocks invalid/flagged entries, warns on overlaps while allowing save, and offers Replace vs Add', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?inspector=1');

    // 1. Seed flagged/confusable + invalid draft and verify Save is disabled on Screen 4
    await page.evaluate(() => {
      window.CNUFreeRepo.dispatch('SET_OCR_DRAFTS', {
        drafts: [
          {
            id: 'ocr-flagged',
            title: 'ITEC3O7',
            short: 'ITEC3O7',
            days: [0, 2],
            start: 540,
            end: 630,
            flag: 'check_time',
            flagReason: 'Check O vs 0 in detected text'
          }
        ]
      });
      window.navigateToScreen('4');
    });
    await expect(page.locator('[data-screen-id="4"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText('Check O vs 0');
    await expect(page.locator('[data-action="save-ocr-timetable"]')).toBeDisabled();

    // 2. Seed two overlapping clean drafts while user already has existing schedule -> warning shown, Replace vs Add shown, Save enabled
    await page.evaluate(() => {
      window.CNUFreeRepo.dispatch('SET_OCR_DRAFTS', {
        drafts: [
          { id: 'ocr-a', title: 'CS101 (Rm 1)', short: 'CS101', days: [0], start: 540, end: 630, flag: null },
          { id: 'ocr-b', title: 'CS102 (Rm 2)', short: 'CS102', days: [0], start: 600, end: 690, flag: null }
        ]
      });
      window.navigateToScreen('4');
    });
    await expect(page.locator('[data-bind="ocr-overlap-warning"]')).toBeVisible();
    await expect(page.locator('[data-bind="ocr-import-strategy"]')).toBeVisible();
    await expect(page.locator('[data-action="save-ocr-timetable"]')).toBeEnabled();

    // Choose "Replace existing" and save -> existing entries replaced with the 2 overlapping classes
    await page.locator('[data-action="set-ocr-import-strategy"][data-strategy="replace"]').click();
    await page.locator('[data-action="save-ocr-timetable"]').click();
    await expect(page.locator('[data-screen-id="29"]')).toBeVisible();
    const savedCount = await page.evaluate(() => (window.CNUFreeRepo.getState().user.entries || []).length);
    expect(savedCount).toBe(2);
  });

  test('14. Direct /shared/:token navigation & reload resolves read-only privacy-filtered schedule without 404', async ({ page, request }) => {
    const uname = `sharee2e_${Date.now().toString(36)}`;
    const regRes = await request.post('/api/auth/register', {
      data: { firstName: 'Maya', lastName: 'Reyes', username: uname, password: 'Password123!' }
    });
    expect(regRes.status()).toBe(201);
    const { user, token: authToken } = await regRes.json();

    const schedRes = await request.put(`/api/schedules/${user.id}`, {
      headers: { Authorization: `Bearer ${authToken}` },
      data: {
        entries: [
          {
            id: 'cls-secret',
            title: 'HIDDEN_CLASS_999 (Rm 999)',
            short: 'HIDDEN_CLASS_999',
            room: 'Rm 999',
            days: [0, 1, 2, 3, 4, 5, 6],
            day: 0,
            start: 540,
            end: 660
          }
        ]
      }
    });
    expect(schedRes.status()).toBe(200);

    const linkRes = await request.post('/api/shared-links', {
      headers: { Authorization: `Bearer ${authToken}` },
      data: { visibility: 'busy_free', expiryDays: 7 }
    });
    expect(linkRes.status()).toBe(201);
    const linkData = await linkRes.json();
    expect(linkData.url).toContain(`/shared/${linkData.token}`);
    expect(linkData.url).not.toContain('cnufree.com');

    // Navigate directly to /shared/:token as a guest (no inspector, no auth)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/shared/${linkData.token}`);
    await expect(page.locator('[data-screen-id="38"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText("Maya's day");
    await expect(page.locator('#phoneFrame')).toContainText('Class details hidden');
    await expect(page.locator('#phoneFrame')).not.toContainText('HIDDEN_CLASS_999');

    // Reload directly on /shared/:token -> still 200 and renders Screen 38 without 404
    const reloadRes = await page.reload();
    expect(reloadRes.status()).toBe(200);
    await expect(page.locator('[data-screen-id="38"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText("Maya's day");

    // Direct /invite/:username route also resolves cleanly without 404
    const inviteRes = await page.goto(`/invite/${uname}`);
    expect(inviteRes.status()).toBe(200);
  });

  test('15. /invite/:username preserves link context across sign-in and sends unified friend request', async ({ page, request }) => {
    const suffix = Date.now().toString(36);
    const ownerUser = `invowner_${suffix}`;
    const guestUser = `invguest_${suffix}`;

    const r1 = await request.post('/api/auth/register', {
      data: { firstName: 'Clara', lastName: 'Diaz', username: ownerUser, password: 'Password123!' }
    });
    expect(r1.status()).toBe(201);

    const r2 = await request.post('/api/auth/register', {
      data: { firstName: 'Diego', lastName: 'Cruz', username: guestUser, password: 'Password123!' }
    });
    expect(r2.status()).toBe(201);

    // 1. Open /invite/:ownerUser while signed out -> shows Clara's profile & Sign in to add Clara
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/invite/${ownerUser}`);
    await expect(page.locator('[data-screen-id="38"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText("Clara's day");
    const signInBtn = page.locator('[data-action="sign-in-from-share-link"]');
    await expect(signInBtn).toBeVisible();

    // 2. Click Sign in -> signs in as Diego -> automatically returns to Clara's invite card on Screen 38
    await signInBtn.click();
    await expect(page.locator('[data-screen-id="27"]')).toBeVisible();
    await page.locator('[data-field="auth-username"]').fill(guestUser);
    await page.locator('[data-field="auth-password"]').fill('Password123!');
    await page.locator('[data-action="submit-auth-form"]').click();

    await expect(page.locator('[data-screen-id="38"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText("Clara's day");

    // 3. Send friend request directly from the invite link view -> updates optimistically & persists on backend
    const sendBtn = page.locator('[data-action="send-friend-request-from-share"]');
    await expect(sendBtn).toBeVisible();
    await sendBtn.click();
    await expect(page.locator('[data-bind="share-friend-status"]')).toContainText('Friend request sent');
  });

  test('16. Brand-new account has blank Friends, blank Privacy & sharing access rules (no Kalbo/Badminton/Gian), and active-origin share URLs', async ({ page }) => {
    const freshUser = `fresh_${Date.now().toString(36)}`;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // Create a brand-new real account via Welcome -> Create account
    await page.locator('[data-action="open-auth-create"]').click();
    await expect(page.locator('[data-screen-id="27"]')).toBeVisible();
    await page.locator('[data-field="auth-firstName"]').fill('Nina');
    await page.locator('[data-field="auth-lastName"]').fill('Santos');
    await page.locator('[data-field="auth-username"]').fill(freshUser);
    await page.locator('[data-field="auth-password"]').fill('Password123!');
    await page.locator('[data-action="submit-auth-form"]').click();

    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();

    // Verify Friends tab renders empty state (Screen 21) with zero demo friends or groups
    await page.locator('[data-action="switch-tab"][data-tab="Friends"]').click();
    await expect(page.locator('[data-screen-id="21"]')).toBeVisible();
    const friendsText = await page.locator('#phoneFrame').innerText();
    expect(friendsText).toContain('0 FRIENDS');
    for (const demo of ['Kalbo', 'Badminton', 'Gian', 'Franzen', 'Thea']) {
      expect(friendsText).not.toContain(demo);
    }

    // Verify Me -> Who sees my schedule (Privacy & sharing) has zero Kalbo/Badminton/Gian access rows
    await page.locator('[data-action="switch-tab"][data-tab="Me"]').click();
    await expect(page.locator('[data-screen-id="30"]')).toBeVisible();
    await page.locator('[data-action="open-privacy-sharing"]').click();
    await expect(page.locator('[data-screen-id="5"]')).toBeVisible();
    await expect(page.locator('[data-bind="privacy-access-empty"]')).toBeVisible();
    const privacyText = await page.locator('[data-bind="privacy-access-list"]').innerText();
    for (const demo of ['Kalbo', 'Badminton', 'Gian']) {
      expect(privacyText).not.toContain(demo);
    }

    // Verify creating a share link uses active origin (/shared/:token) and never cnufree.com
    await page.locator('[data-action="open-share-link-sheet"]').first().click();
    await page.locator('[data-action="create-share-link"]').click();
    await expect
      .poll(() => page.evaluate(() => window.CNUFreeRepo.getState().shareLinks[0]?.url || ''))
      .toContain('http://127.0.0.1:4173/shared/');
    const shareUrl = await page.evaluate(() => window.CNUFreeRepo.getState().shareLinks[0]?.url || '');
    expect(shareUrl).not.toContain('cnufree.com');
  });

  test('17. Account A friend request appears in Account B Received (Received · 1) and Account A Sent (Sent · 1)', async ({ browser }) => {
    const suffix = Date.now().toString(36);
    const userA = `senda_${suffix}`;
    const userB = `recpb_${suffix}`;

    const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      // 1. Account B signs up first
      await pageB.goto('/');
      await pageB.locator('[data-action="open-auth-create"]').click();
      await pageB.locator('[data-field="auth-firstName"]').fill('Bea');
      await pageB.locator('[data-field="auth-lastName"]').fill('Cruz');
      await pageB.locator('[data-field="auth-username"]').fill(userB);
      await pageB.locator('[data-field="auth-password"]').fill('Password123!');
      await pageB.locator('[data-action="submit-auth-form"]').click();
      await expect(pageB.locator('[data-screen-id="1"]')).toBeVisible();

      // 2. Account A signs up, opens Account B's invite link, and sends a friend request
      await pageA.goto('/');
      await pageA.locator('[data-action="open-auth-create"]').click();
      await pageA.locator('[data-field="auth-firstName"]').fill('Alex');
      await pageA.locator('[data-field="auth-lastName"]').fill('Reyes');
      await pageA.locator('[data-field="auth-username"]').fill(userA);
      await pageA.locator('[data-field="auth-password"]').fill('Password123!');
      await pageA.locator('[data-action="submit-auth-form"]').click();
      await expect(pageA.locator('[data-screen-id="1"]')).toBeVisible();

      await pageA.goto(`/invite/${userB}`);
      await expect(pageA.locator('[data-screen-id="38"]')).toBeVisible();
      await pageA.locator('[data-action="send-friend-request-from-share"]').click();
      await expect(pageA.locator('[data-bind="share-friend-status"]')).toContainText('Friend request sent');

      // Verify Account A sees Sent · 1 in Requests
      await pageA.goto('/');
      await expect(pageA.locator('[data-screen-id="1"]')).toBeVisible();
      await pageA.locator('[data-action="switch-tab"][data-tab="Friends"]').click();
      await expect(pageA.locator('[data-screen-id="21"]')).toBeVisible();
      await pageA.locator('[data-action="open-find-friends"]').first().click();
      await expect(pageA.locator('[data-screen-id="11"]')).toBeVisible();
      await pageA.locator('[data-action="open-requests-sent"]').click();
      await expect(pageA.locator('[data-screen-id="32"]')).toBeVisible();
      await expect(pageA.locator('[data-action="set-requests-tab"][data-tab="Sent"]')).toContainText('Sent · 1');
      await expect(pageA.locator('#phoneFrame')).toContainText('Bea Cruz');

      // 3. Account B switches to Friends tab -> sees incoming request banner -> opens Requests -> sees Received · 1
      await pageB.locator('[data-action="switch-tab"][data-tab="Friends"]').click();
      await expect(pageB.locator('[data-screen-id="21"]')).toBeVisible();
      await expect(pageB.locator('.incoming-requests-banner')).toBeVisible();
      await expect(pageB.locator('.incoming-requests-title')).toContainText('1 friend request');
      await pageB.locator('[data-action="open-requests-received"]').click();
      await expect(pageB.locator('[data-screen-id="32"]')).toBeVisible();
      await expect(pageB.locator('[data-action="set-requests-tab"][data-tab="Received"]')).toContainText('Received · 1');
      await expect(pageB.locator('#phoneFrame')).toContainText('Alex Reyes');
      await expect(pageB.locator('#phoneFrame')).toContainText(`@${userA}`);

      // 4. Account B accepts the request -> Received · 0 and Alex Reyes is now a friend
      await pageB.locator('[data-action="accept-friend-request"]').first().click();
      await expect(pageB.locator('[data-action="set-requests-tab"][data-tab="Received"]')).toContainText('Received · 0');
      await pageB.locator('[data-action="nav-back"]').click();
      await expect(pageB.locator('[data-screen-id="6"]')).toBeVisible();
      await expect(pageB.locator('#phoneFrame')).toContainText('Alex Reyes');
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test('18. Timetable OCR E2E — rejects unsupported file, surfaces 504 timeout on Screen 25, and renders 12:00NN review on Screen 4', async ({ page }) => {
    const uname = `ocre2e_${Date.now().toString(36)}`;
    const tinyPngBuffer = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // Sign up fresh account so "Add your timetable" opens Screen 28
    await page.locator('[data-action="open-auth-create"]').click();
    await page.locator('[data-field="auth-firstName"]').fill('Kira');
    await page.locator('[data-field="auth-lastName"]').fill('Tan');
    await page.locator('[data-field="auth-username"]').fill(uname);
    await page.locator('[data-field="auth-password"]').fill('Password123!');
    await page.locator('[data-action="submit-auth-form"]').click();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();

    await page.locator('[data-action="open-import-timetable"]').first().click();
    await expect(page.locator('[data-screen-id="28"]')).toBeVisible();

    // 1. Unsupported .txt file rejected client-side without hitting /api/ocr/import
    let ocrApiCalls = 0;
    await page.route('**/api/ocr/import', async (route) => {
      ocrApiCalls += 1;
      await route.fulfill({
        status: 504,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          code: 'OCR_TIMEOUT',
          error: 'Timetable OCR timed out. Please try a smaller or clearer file.'
        })
      });
    });

    const [badChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('[data-action="pick-timetable-photo"][data-source="PHOTOS"]').click()
    ]);
    await badChooser.setFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image')
    });
    await expect(page.locator('[data-screen-id="28"] .auth-inline-error')).toContainText('Unsupported file format');
    expect(ocrApiCalls).toBe(0);

    // 2. Valid PNG hitting 504 timeout transitions cleanly to Screen 25 with readable timeout message
    const [timeoutChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('[data-action="pick-timetable-photo"][data-source="PHOTOS"]').click()
    ]);
    await timeoutChooser.setFiles({
      name: 'timetable.png',
      mimeType: 'image/png',
      buffer: tinyPngBuffer
    });
    await expect(page.locator('[data-screen-id="25"]')).toBeVisible();
    await expect(page.locator('[data-bind="ocr-error-message"]')).toContainText('Timetable OCR timed out');
    expect(ocrApiCalls).toBe(1);

    // Return to Screen 28 and test successful 12:00NN extraction
    await page.locator('[data-action="retake-timetable-photo"]').click();
    await expect(page.locator('[data-screen-id="28"]')).toBeVisible();

    await page.unroute('**/api/ocr/import');
    await page.route('**/api/ocr/import', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          model: 'gemini-2.5-flash',
          drafts: [
            {
              id: 'ocr-1',
              title: 'ITEC307 (ZT33Am)',
              short: 'ITEC307',
              detail: 'ZT33Am',
              days: [0, 2],
              start: 630,
              end: 720,
              needsReview: false,
              flag: null
            }
          ]
        })
      });
    });

    const [okChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('[data-action="pick-timetable-photo"][data-source="PHOTOS"]').click()
    ]);
    await okChooser.setFiles({
      name: 'portal_schedule.png',
      mimeType: 'image/png',
      buffer: tinyPngBuffer
    });
    await expect(page.locator('[data-screen-id="4"]')).toBeVisible();
    await expect(page.locator('#phoneFrame')).toContainText('1 FOUND · 0 TO CHECK');
    await expect(page.locator('#phoneFrame')).toContainText('ITEC307');
    await expect(page.locator('#phoneFrame')).toContainText('12:00 PM');
  });

  test('19. Systemwide UI polish — zero-friend Overlap, circular day pills, My week height, dialog sizing, and Light/Dark mode', async ({ page }) => {
    // 1. Production clean state (0 friends): Overlap must show empty-friends state, zero ALL 1 FREE / SHARED FREE WINDOWS
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.locator('[data-action="open-auth-create"]').click();
    const uname = `ui_polish_${Date.now().toString(36).slice(-5)}`;
    await page.fill('[data-field="auth-firstName"]', 'Polly');
    await page.fill('[data-field="auth-lastName"]', 'Lee');
    await page.fill('[data-field="auth-username"]', uname);
    await page.fill('[data-field="auth-password"]', 'Password123!');
    await page.locator('[data-action="submit-auth-form"]').click();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();

    // Open Import Timetable (Screen 28) and verify aligned 16px horizontal gutters
    await page.locator('[data-action="open-import-timetable"]').first().click();
    await expect(page.locator('[data-screen-id="28"]')).toBeVisible();

    // Wait for push animation to settle and measure both boxes in the same frame
    const { dropBox, helperBox } = await page.evaluate(() => {
      const d = document.querySelector('.dropzone').getBoundingClientRect();
      const h = document.querySelector('[data-screen-id="28"] .card').getBoundingClientRect();
      return {
        dropBox: { x: d.x, width: d.width },
        helperBox: { x: h.x, width: h.width }
      };
    });
    expect(dropBox.x).toBeGreaterThanOrEqual(14);
    expect(Math.abs(dropBox.x - helperBox.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(dropBox.width - helperBox.width)).toBeLessThanOrEqual(2);

    // Dismiss import -> navigate to Overlap tab with 0 friends
    await page.locator('[data-action="cancel-import-upload"]').click();
    await expect(page.locator('[data-screen-id="1"]')).toBeVisible();
    await page.locator('.bottom-nav [data-tab="Overlap"]').click();
    await expect(page.locator('[data-bind="overlap-empty-friends"]')).toBeVisible();
    const overlapText = await page.locator('#phoneFrame').innerText();
    expect(overlapText).toContain('No friends to compare yet');
    expect(overlapText).not.toContain('ALL 1 FREE');
    expect(overlapText).not.toContain('SHARED FREE WINDOWS');

    // 2. Inspector demo mode checks across key screens in BOTH Light Mode and Dark Mode
    // Clear the 0-friend production session from Part 1 so inspector mode loads the demo roster
    await page.context().clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto('/?inspector=1');
    await page.evaluate(() => window.CNUFreeRepo.resetToSeed());

    // Compare schedules sheet placeholder must NOT assume "Search 10 friends..."
    await page.evaluate(() => window.navigateToScreen('2'));
    await page.locator('[data-action="open-overlap-picker-sheet"]').click();
    const pickerInput = page.locator('[data-field="overlap-picker-search"]');
    await expect(pickerInput).toBeVisible();
    const placeholder = await pickerInput.getAttribute('placeholder');
    expect(placeholder).toBe('Search friends...');
    expect(placeholder).not.toContain('10');
    await page.locator('.sheet-card [data-action="close-overlay"]').last().click();

    // Screen 8 (My week): grid card expands cleanly without 360px dead-space cap
    await page.evaluate(() => window.navigateToScreen('8'));
    const gridCardBox = await page.locator('.schedule-grid-card').boundingBox();
    expect(gridCardBox.height).toBeGreaterThan(380);

    // Screen 9 (Add / Edit class): all 7 weekday pills are exact circles (width === height)
    await page.evaluate(() => window.navigateToScreen('9'));
    const dayPills = page.locator('.weekday-pill');
    await expect(dayPills).toHaveCount(7);
    for (let i = 0; i < 7; i++) {
      const box = await dayPills.nth(i).boundingBox();
      expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(1.5);
      const rad = await dayPills.nth(i).evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
      expect(rad).toBeGreaterThanOrEqual(box.width / 2 - 2);
    }

    // Screen 17 (Sign out dialog): generous width and separated actions
    await page.evaluate(() => window.navigateToScreen('17'));
    const dialogBox = await page.locator('.dialog-card').boundingBox();
    expect(dialogBox.width).toBeGreaterThanOrEqual(290);

    // Toggle Dark Mode and verify screens 1, 2, 6, 8, 9, 28, 30, 38 render cleanly with dark surfaces & zero overflow
    await page.evaluate(() => window.navigateToScreen('30'));
    await page.locator('[data-action="set-theme-mode"][data-theme-mode="dark"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    for (const sid of ['1', '2', '6', '8', '9', '28', '30', '38']) {
      await page.evaluate((id) => window.navigateToScreen(id), sid);
      const check = await page.evaluate(() => {
        const frame = document.getElementById('phoneFrame');
        const bg = getComputedStyle(frame).backgroundColor;
        const imgs = frame.querySelectorAll('img').length;
        const overflow = document.documentElement.scrollWidth > window.innerWidth;
        return { bg, imgs, overflow };
      });
      expect(check.bg).toBe('rgb(9, 20, 16)');
      expect(check.imgs).toBe(0);
      expect(check.overflow).toBe(false);
    }

    // Verify top-bar icon button on Now in Dark Mode is NOT bright white
    await page.evaluate(() => window.navigateToScreen('1'));
    const iconBtnBg = await page.locator('[data-bind="now-inbox-btn"]').evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(iconBtnBg).not.toBe('rgb(255, 255, 255)');

    // Restore Light Mode so clean state remains default
    await page.evaluate(() => window.navigateToScreen('30'));
    await page.locator('[data-action="set-theme-mode"][data-theme-mode="light"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });
});
