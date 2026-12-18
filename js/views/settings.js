/**
 * views/settings.js — Settings panel
 *
 * Sections:
 *   1. Trello connection (API key + OAuth token)
 *   2. Working hours per day of week
 *   3. Time slot types (work bands on calendar)
 *   4. Auto-scheduler
 *   5. Google Calendar (optional busy-block integration)
 */

import { getState, setState } from "../store.js";
import { saveSettings, isBoardEnabled } from "../db.js";
import { connectCalendar, isCalendarConnected } from "../calendar.js";
import { runScheduler } from "../scheduler.js";
import { toast, dateKey } from "../ui-utils.js";
import {
  isConnected, getApiKey, startOAuth, clearCredentials, loadCredentials,
  clearAllBlockerIds,
} from "../trello.js";
import { loadTrelloData, rerenderCurrent } from "../main.js";

const DAY_NAMES  = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const DAY_ABBREV = ["Su","Mo","Tu","We","Th","Fr","Sa"];

export function renderSettings() {
  const el = document.getElementById("view-settings");
  const { settings } = getState();
  const wh = settings?.workingHours ?? {};

  const connected   = isConnected();
  const allBoards   = getState().allBoards ?? [];

  el.innerHTML = `
    <div class="view-header">
      <h2>Settings</h2>
    </div>

    <!-- Trello connection -->
    <section class="settings-section">
      <h3>Trello Connection</h3>
      <p class="settings-hint">
        Connect your Trello account so the app can read your boards and cards.
        Your API key and token are stored only in your browser's localStorage.
      </p>
      <div class="cal-status">
        Status: <span id="trello-status-text">${connected ? "Connected" : "Not connected"}</span>
      </div>

      ${connected ? `
        <div class="settings-hint" style="margin-top: 0.5rem;">
          API key: <code>${esc(getApiKey())}</code>
        </div>
        <div style="display:flex;gap:0.5rem;margin-top:0.75rem;">
          <button class="btn-secondary" id="trello-refresh">🔄 Refresh boards &amp; cards</button>
          <button class="btn-ghost"     id="trello-disconnect">Disconnect</button>
        </div>

        ${allBoards.length ? `
        <div style="margin-top:1.25rem;">
          <p class="settings-hint" style="margin-bottom:8px;">Import cards from these boards. Boards you make later are turned on automatically.</p>
          <div class="board-filter-list">
            ${allBoards.map(b => `
              <label class="board-filter-row">
                <input type="checkbox" class="board-enabled-chk" data-board-id="${b.id}"
                       ${isBoardEnabled(b.id, settings) ? "checked" : ""} />
                ${esc(b.name)}
              </label>
            `).join("")}
          </div>
          <button class="btn-ghost btn-sm mt-sm" id="save-board-filter">Save board selection</button>
        </div>
        ` : ""}
      ` : `
        <div class="form-row" style="margin-top:0.75rem;">
          <label>Trello API Key <span class="hint">— from <a href="https://trello.com/app-key" target="_blank" rel="noopener">trello.com/app-key</a></span></label>
          <input type="text" id="trello-api-key" placeholder="Paste your API key here" autocomplete="off"
                 value="${esc(localStorage.getItem("trello_key_pending") ?? "")}" />
        </div>
        <button class="btn-primary" id="trello-connect">Connect Trello →</button>
      `}

      <details class="setup-instructions" style="margin-top:1rem;">
        <summary>Setup instructions</summary>
        <ol>
          <li>Go to <a href="https://trello.com/app-key" target="_blank" rel="noopener">trello.com/app-key</a> and copy your API Key.</li>
          <li>Paste it in the field above and click "Connect Trello →".</li>
          <li>Trello will ask you to approve access — click Allow.</li>
          <li>You'll be redirected back here automatically.</li>
        </ol>
      </details>
    </section>

    <!-- Working hours -->
    <section class="settings-section">
      <h3>Working Hours</h3>
      <p class="settings-hint">Set your available working hours per day. Leave blank to mark a day off.</p>
      <div class="working-hours-grid">
        ${DAY_NAMES.map((name, dow) => {
          const h = wh[dow];
          return `
            <div class="wh-row">
              <label class="wh-day">
                <input type="checkbox" class="wh-enabled" data-dow="${dow}" ${h ? "checked" : ""} />
                ${name}
              </label>
              <input type="time" class="wh-start" data-dow="${dow}" value="${h?.start ?? "09:00"}" ${!h ? "disabled" : ""} />
              <span>–</span>
              <input type="time" class="wh-end" data-dow="${dow}" value="${h?.end ?? "17:00"}" ${!h ? "disabled" : ""} />
            </div>
          `;
        }).join("")}
      </div>
      <button class="btn-primary" id="save-working-hours">Save working hours</button>
    </section>

    <!-- Spot hours -->
    <section class="settings-section">
      <h3>Spot Hours</h3>
      <p class="settings-hint">
        Add a one-off block of time on a specific date — for example, "I want to
        work 2 hours this Saturday." Spot hours are added on top of your regular
        working hours for that day, so you can open up time on a day that's
        normally off. The scheduler re-runs automatically whenever you add or
        remove a block.
      </p>
      <div class="spot-hours-form">
        <input type="date" id="spot-date" value="${esc(dateKey(new Date()))}" />
        <input type="time" id="spot-start" value="09:00" />
        <span>–</span>
        <input type="time" id="spot-end" value="11:00" />
        <button class="btn-secondary" id="add-spot-hours">Add spot hours</button>
      </div>
      <div id="spot-hours-list" class="spot-hours-list">
        ${renderSpotHoursList(settings?.spotHours ?? {})}
      </div>
    </section>

    <!-- Scheduler -->
    <section class="settings-section">
      <h3>Auto-Scheduler</h3>
      <p class="settings-hint">Automatically place unscheduled Trello cards in the latest available slot before their due date.</p>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
        <button class="btn-primary" id="run-scheduler">Run auto-scheduler</button>
        <button class="btn-ghost"   id="reset-blockers">Reset blocker data</button>
      </div>
      <p class="settings-hint" style="margin-top:0.5rem;">
        "Reset blocker data" clears any locally-saved blocker relationships and re-imports them fresh from Trello.
        Use this if cards are showing stale or incorrect blockers.
      </p>
      <div id="scheduler-result" class="scheduler-result hidden"></div>
    </section>

    <!-- Google Calendar -->
    <section class="settings-section">
      <h3>Google Calendar</h3>
      <p class="settings-hint">
        Connect your Google Calendar so the scheduler can avoid your busy blocks.<br/>
        <strong>Read-only</strong> — this app never writes to your calendar.
      </p>
      <div class="cal-status">
        Status: <span id="cal-status-text">${isCalendarConnected() ? "Connected" : "Not connected"}</span>
      </div>
      <button class="btn-secondary" id="connect-calendar">
        ${isCalendarConnected() ? "Reconnect Calendar" : "Connect Google Calendar"}
      </button>
      <details class="setup-instructions">
        <summary>Setup instructions</summary>
        <ol>
          <li>Open <code>js/firebase-config.js</code> and set <code>GOOGLE_CALENDAR_CLIENT_ID</code>.</li>
          <li>In Google Cloud Console, enable the <em>Google Calendar API</em>.</li>
          <li>Create an OAuth 2.0 Web Client ID; add this page's origin to Authorized JS origins.</li>
          <li>Add your email as a test user in the OAuth consent screen.</li>
          <li>Click "Connect Google Calendar" above and sign in.</li>
        </ol>
      </details>
    </section>
  `;

  // ── Trello section ────────────────────────────────────────────────────────────
  if (connected) {
    el.querySelector("#trello-refresh").addEventListener("click", async () => {
      const btn = el.querySelector("#trello-refresh");
      btn.disabled = true;
      btn.textContent = "Refreshing…";
      try {
        await loadTrelloData();
        btn.textContent = "Scheduling…";
        const { scheduled, late, warnings } = await runScheduler();
        rerenderCurrent();
        const lateMsg = late.length ? `, ${late.length} past due` : "";
        const warnMsg = warnings.length ? `, ${warnings.length} unschedulable` : "";
        toast(`Refreshed & scheduled ${scheduled.length} task${scheduled.length !== 1 ? "s" : ""}${lateMsg}${warnMsg}`, "success");
      } catch (err) {
        toast("Refresh failed: " + err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "🔄 Refresh boards & cards";
      }
    });

    const saveBoardFilterBtn = el.querySelector("#save-board-filter");
    if (saveBoardFilterBtn) {
      saveBoardFilterBtn.addEventListener("click", async () => {
        // Keep the boards turned OFF, so boards made later are on by default.
        const unchecked = [...el.querySelectorAll(".board-enabled-chk:not(:checked)")]
          .map(c => c.dataset.boardId);
        saveSettings({ disabledBoardIds: unchecked, enabledBoardIds: null });
        setState({ settings: { ...getState().settings, disabledBoardIds: unchecked, enabledBoardIds: null } });
        saveBoardFilterBtn.disabled = true;
        saveBoardFilterBtn.textContent = "⏳ Reloading…";
        try {
          await loadTrelloData();
          toast("Board selection saved!", "success");
        } finally {
          saveBoardFilterBtn.disabled = false;
          saveBoardFilterBtn.textContent = "Save board selection";
        }
      });
    }

    el.querySelector("#trello-disconnect").addEventListener("click", () => {
      if (!confirm("Disconnect Trello? This will clear your API key and token from the browser.")) return;
      clearCredentials();
      setState({ trelloConnected: false, projects: [], tasks: [] });
      toast("Trello disconnected.", "info");
      renderSettings();
      document.getElementById("config-banner").style.display = "";
    });
  } else {
    el.querySelector("#trello-connect").addEventListener("click", () => {
      const key = el.querySelector("#trello-api-key").value.trim();
      if (!key) { toast("Please paste your Trello API key first.", "error"); return; }
      startOAuth(key);
    });
  }

  // ── Working hours ─────────────────────────────────────────────────────────────
  el.querySelectorAll(".wh-enabled").forEach(chk => {
    chk.addEventListener("change", () => {
      const dow   = chk.dataset.dow;
      const start = el.querySelector(`.wh-start[data-dow="${dow}"]`);
      const end   = el.querySelector(`.wh-end[data-dow="${dow}"]`);
      start.disabled = !chk.checked;
      end.disabled   = !chk.checked;
    });
  });

  el.querySelector("#save-working-hours").addEventListener("click", () => {
    const workingHours = {};
    for (let dow = 0; dow < 7; dow++) {
      const chk   = el.querySelector(`.wh-enabled[data-dow="${dow}"]`);
      const start = el.querySelector(`.wh-start[data-dow="${dow}"]`).value;
      const end   = el.querySelector(`.wh-end[data-dow="${dow}"]`).value;
      workingHours[dow] = chk.checked ? { start, end } : null;
    }
    const updated = { ...(getState().settings ?? {}), workingHours };
    setState({ settings: updated });
    saveSettings({ workingHours });
    toast("Working hours saved! 🕐", "success");
  });

  // ── Spot hours ────────────────────────────────────────────────────────────────
  el.querySelector("#add-spot-hours").addEventListener("click", async () => {
    const date  = el.querySelector("#spot-date").value;
    const start = el.querySelector("#spot-start").value;
    const end   = el.querySelector("#spot-end").value;

    if (!date)          { toast("Pick a date for your spot hours.", "error"); return; }
    if (!start || !end) { toast("Set both a start and end time.", "error"); return; }
    if (end <= start)   { toast("End time must be after the start time.", "error"); return; }

    const spotHours = structuredClone(getState().settings?.spotHours ?? {});
    const existing  = spotHours[date] ?? [];
    if (existing.some(s => s.start === start && s.end === end)) {
      toast("You already added that block.", "info");
      return;
    }
    spotHours[date] = [...existing, { start, end }].sort((a, b) => a.start.localeCompare(b.start));

    persistSpotHours(spotHours);
    await rescheduleAfterSpotChange(el, "Spot hours added");
  });

  el.querySelector("#spot-hours-list").addEventListener("click", async (e) => {
    const btn = e.target.closest(".spot-remove");
    if (!btn) return;
    const { date, index } = btn.dataset;

    const spotHours = structuredClone(getState().settings?.spotHours ?? {});
    if (!spotHours[date]) return;
    spotHours[date].splice(Number(index), 1);
    if (!spotHours[date].length) delete spotHours[date];

    persistSpotHours(spotHours);
    await rescheduleAfterSpotChange(el, "Spot hours removed");
  });

  // ── Auto-scheduler ────────────────────────────────────────────────────────────
  el.querySelector("#run-scheduler").addEventListener("click", async () => {
    const btn = el.querySelector("#run-scheduler");
    const resultDiv = el.querySelector("#scheduler-result");
    btn.disabled = true;
    btn.textContent = "⏳ Scheduling…";
    try {
      const { scheduled, late, warnings } = await runScheduler();
      resultDiv.classList.remove("hidden");
      resultDiv.innerHTML = `
        <p>✅ Scheduled <strong>${scheduled.length}</strong> task${scheduled.length !== 1 ? "s" : ""}.</p>
        ${late.length ? `<p class="warn-text">⚠️ <strong>${late.length}</strong> task${late.length !== 1 ? "s" : ""} scheduled past their due date: ${late.map(t => esc(t.name)).join(", ")}</p>` : ""}
        ${warnings.length ? `<p class="warn-text">⛔ <strong>${warnings.length}</strong> task${warnings.length !== 1 ? "s" : ""} could not be scheduled: ${warnings.map(t => esc(t.name)).join(", ")}</p>` : ""}
      `;
      toast(`Scheduled ${scheduled.length} task${scheduled.length !== 1 ? "s" : ""}! 🗓`, "success");
      rerenderCurrent();
    } catch (err) {
      toast("Scheduler error: " + err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "🗓 Run auto-scheduler";
    }
  });

  el.querySelector("#reset-blockers").addEventListener("click", async () => {
    if (!confirm("Clear all locally-saved blocker data and re-import from Trello?")) return;
    const btn = el.querySelector("#reset-blockers");
    btn.disabled = true;
    btn.textContent = "⏳ Resetting…";
    try {
      clearAllBlockerIds();
      await loadTrelloData();
      toast("Blocker data reset and re-imported from Trello. 🔗", "success");
    } catch (err) {
      toast("Reset failed: " + err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "🔗 Reset blocker data";
    }
  });

  // ── Google Calendar ───────────────────────────────────────────────────────────
  el.querySelector("#connect-calendar").addEventListener("click", async () => {
    try {
      await connectCalendar();
      el.querySelector("#cal-status-text").textContent = "✅ Connected";
      toast("Calendar connected! 📆", "success");
    } catch (err) {
      toast("Calendar error: " + err.message, "error");
    }
  });
}

// ─── Spot hours helpers ─────────────────────────────────────────────────────

/** Persist spotHours to localStorage and the in-memory store together. */
function persistSpotHours(spotHours) {
  setState({ settings: { ...getState().settings, spotHours } });
  saveSettings({ spotHours });
}

/**
 * Re-run the scheduler after spot hours change so tasks flow into (or out of)
 * the new window, then refresh the settings panel and any visible view.
 */
async function rescheduleAfterSpotChange(el, verb) {
  const list = el.querySelector("#spot-hours-list");
  if (list) list.innerHTML = renderSpotHoursList(getState().settings?.spotHours ?? {});
  try {
    const { scheduled } = await runScheduler();
    rerenderCurrent();
    toast(`${verb} — scheduled ${scheduled.length} task${scheduled.length !== 1 ? "s" : ""}.`, "success");
  } catch (err) {
    toast(`${verb}, but scheduling failed: ${err.message}`, "error");
  }
}

/** Render the list of saved spot-hour blocks, grouped and sorted by date. */
function renderSpotHoursList(spotHours) {
  const dates = Object.keys(spotHours).filter(d => spotHours[d]?.length).sort();
  if (!dates.length) {
    return `<p class="settings-hint" style="margin:0;">No spot hours yet.</p>`;
  }
  return dates.map(date => `
    <div class="spot-day">
      <div class="spot-day-label">${esc(formatDateKey(date))}</div>
      <div class="spot-day-blocks">
        ${spotHours[date].map((s, i) => `
          <span class="spot-chip">
            ${esc(formatSpotTime(s.start))} – ${esc(formatSpotTime(s.end))}
            <button class="spot-remove" data-date="${esc(date)}" data-index="${i}"
                    title="Remove" aria-label="Remove spot hours">×</button>
          </span>
        `).join("")}
      </div>
    </div>
  `).join("");
}

/** "2026-08-08" → "Sat, Aug 8, 2026" (parsed in local time, not UTC). */
function formatDateKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
  }).format(date);
}

/** "09:00" → "9:00 AM" */
function formatSpotTime(timeStr) {
  const [h, m] = timeStr.split(":").map(Number);
  const date = new Date(2000, 0, 1, h, m);
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date);
}

function esc(str) {
  return String(str).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}
