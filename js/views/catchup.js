/**
 * views/catchup.js — The catch-up pile
 *
 * Cards more than CATCH_UP_DAYS overdue stop being auto-scheduled (they used
 * to grab the first free hours ahead of work that's actually due). They wait
 * here instead, one row each, so they can be dealt with on purpose:
 *
 *   - "This week": moves the due date to this Friday, so the scheduler plans it.
 *   - "Move": moves the due date to a day you pick.
 *   - "Done": marks the due date complete in Trello.
 *
 * Every action only changes the card's due date or its due-complete mark in
 * Trello. Nothing is ever deleted or archived.
 */

import { getState, setState } from "../store.js";
import { fromTs } from "../db.js";
import { openTaskForm } from "../task-form.js";
import { setCardDue, markCardComplete } from "../trello.js";
import { runScheduler } from "../scheduler.js";
import {
  priorityBadge, formatDate, toast, confirmAction,
  isCatchUp, CATCH_UP_DAYS, startOfDay, addDays,
} from "../ui-utils.js";

const DUE_HOUR = 9; // new due dates land at 9 AM local time

export function catchUpTasks(tasks, now = new Date()) {
  return tasks.filter(t => isCatchUp(t, now));
}

export function renderCatchup() {
  const el = document.getElementById("view-catchup");
  const { tasks, projects } = getState();
  const pile = catchUpTasks(tasks);
  const boardIds = new Set(pile.map(t => t.projectId));
  const boards = projects.filter(p => boardIds.has(p.id));

  el.innerHTML = `
    <div class="view-header">
      <h2>Catch-up</h2>
      <div class="header-actions">
        <span class="settings-hint" style="font-size:0.85rem;">
          Cards more than ${CATCH_UP_DAYS} days overdue. They stay off your calendar until you give them a new date or mark them done.
        </span>
      </div>
    </div>

    <div class="filters-bar">
      <select id="catchup-filter-project">
        <option value="">All boards (${pile.length})</option>
        ${boards.map(p => {
          const n = pile.filter(t => t.projectId === p.id).length;
          return `<option value="${p.id}">${esc(p.name)} (${n})</option>`;
        }).join("")}
      </select>
      <input type="text" id="catchup-filter-search" placeholder="Search cards..." />
    </div>

    <div class="catchup-bulk" id="catchup-bulk"></div>

    <div id="catchup-table-container"></div>
  `;

  ["catchup-filter-project", "catchup-filter-search"]
    .forEach(id => el.querySelector("#" + id).addEventListener("input", () => applyFilters(el)));

  applyFilters(el);
}

function currentFilter(el) {
  return {
    projectId: el.querySelector("#catchup-filter-project")?.value ?? "",
    search:    (el.querySelector("#catchup-filter-search")?.value ?? "").toLowerCase(),
  };
}

function filteredPile(el) {
  const { projectId, search } = currentFilter(el);
  return catchUpTasks(getState().tasks)
    .filter(t => !projectId || t.projectId === projectId)
    .filter(t => !search || t.name.toLowerCase().includes(search))
    .sort((a, b) => fromTs(a.dueDate) - fromTs(b.dueDate)); // oldest first
}

function applyFilters(el) {
  const list = filteredPile(el);
  const container = el.querySelector("#catchup-table-container");
  const bulk = el.querySelector("#catchup-bulk");

  if (!list.length) {
    bulk.innerHTML = "";
    container.innerHTML = `<p class="empty-state">Nothing in the catch-up pile. 🎉</p>`;
    return;
  }

  // Bulk actions apply only when a single board is picked, so a whole stale
  // board (say, last year's curriculum) can be cleared in one go.
  const { projectId } = currentFilter(el);
  bulk.innerHTML = projectId ? `
    <span class="catchup-bulk-label">All ${list.length} shown:</span>
    <button class="btn-secondary btn-sm" id="catchup-bulk-done">Mark all done</button>
    <input type="date" id="catchup-bulk-date" />
    <button class="btn-secondary btn-sm" id="catchup-bulk-move">Move all</button>
  ` : "";

  container.innerHTML = `
    <table class="task-table catchup-table">
      <thead>
        <tr>
          <th>Card</th>
          <th>Board</th>
          <th>Was due</th>
          <th>Priority</th>
          <th>Est. hrs</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${list.map(taskRow).join("")}
      </tbody>
    </table>
  `;

  container.querySelectorAll("tr[data-task-id]").forEach(row => {
    row.addEventListener("click", () => {
      const task = getState().tasks.find(t => t.id === row.dataset.taskId);
      if (task) openTaskForm(task);
    });
  });

  container.querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", async e => {
      e.stopPropagation();
      const id = btn.dataset.taskId;
      const action = btn.dataset.action;
      if (action === "week") {
        await moveCards(el, [id], thisFriday());
      } else if (action === "move") {
        const input = container.querySelector(`input[data-date-for="${id}"]`);
        const day = parseDateInput(input?.value);
        if (!day) { toast("Pick a date first", "error"); return; }
        await moveCards(el, [id], day);
      } else if (action === "done") {
        await completeCards(el, [id]);
      }
    });
  });

  bulk.querySelector("#catchup-bulk-done")?.addEventListener("click", async () => {
    const ids = list.map(t => t.id);
    if (!confirmAction(`Mark ${ids.length} card${ids.length > 1 ? "s" : ""} done in Trello? They stay on the board, with the due date ticked complete.`)) return;
    await completeCards(el, ids);
  });

  bulk.querySelector("#catchup-bulk-move")?.addEventListener("click", async () => {
    const day = parseDateInput(bulk.querySelector("#catchup-bulk-date")?.value);
    if (!day) { toast("Pick a date first", "error"); return; }
    const ids = list.map(t => t.id);
    if (!confirmAction(`Move ${ids.length} card${ids.length > 1 ? "s" : ""} to ${formatDate(day)}?`)) return;
    await moveCards(el, ids, day);
  });
}

function taskRow(task) {
  const { projects } = getState();
  const project = projects.find(p => p.id === task.projectId);
  const stage   = project?.stages?.find(s => s.id === task.stageId);
  const due     = fromTs(task.dueDate);
  const daysLate = Math.round((startOfDay(new Date()) - startOfDay(due)) / 86400000);

  return `
    <tr data-task-id="${task.id}">
      <td class="task-name-cell">
        ${esc(task.name)}
        ${task.trelloUrl ? ` <a href="${task.trelloUrl}" target="_blank" rel="noopener" class="trello-card-link" onclick="event.stopPropagation()" title="Open in Trello">↗</a>` : ""}
      </td>
      <td>${project ? esc(project.name) : "—"}${stage ? ` <span class="task-list-name">(${esc(stage.name)})</span>` : ""}</td>
      <td>${formatDate(due)} <span class="task-list-name">(${daysLate} days ago)</span></td>
      <td>${priorityBadge(task.priority)}</td>
      <td>${task.estimatedHours}h</td>
      <td class="task-actions catchup-actions" onclick="event.stopPropagation()">
        <button class="btn-secondary btn-sm" data-action="week" data-task-id="${task.id}" title="Move the due date to this Friday">This week</button>
        <input type="date" data-date-for="${task.id}" aria-label="New due date" />
        <button class="btn-ghost btn-sm" data-action="move" data-task-id="${task.id}">Move</button>
        <button class="btn-ghost btn-sm" data-action="done" data-task-id="${task.id}" title="Mark the due date complete in Trello">Done</button>
      </td>
    </tr>
  `;
}

// ─── Actions ──────────────────────────────────────────────────────────────────

async function moveCards(el, ids, day) {
  const due = new Date(day);
  due.setHours(DUE_HOUR, 0, 0, 0);
  const ok = [];
  for (const id of ids) {
    try {
      await setCardDue(id, due);
      ok.push(id);
    } catch (err) {
      console.error("[catchup] move failed", id, err);
    }
  }
  patchTasks(ok, { dueDate: due });
  report(ok.length, ids.length, `Moved to ${formatDate(due)}`);
  await afterChange(el);
}

async function completeCards(el, ids) {
  const ok = [];
  for (const id of ids) {
    try {
      await markCardComplete(id);
      ok.push(id);
    } catch (err) {
      console.error("[catchup] complete failed", id, err);
    }
  }
  patchTasks(ok, { completed: true, completedAt: new Date() });
  report(ok.length, ids.length, "Marked done");
  await afterChange(el);
}

function patchTasks(ids, patch) {
  if (!ids.length) return;
  const set = new Set(ids);
  setState({ tasks: getState().tasks.map(t => set.has(t.id) ? { ...t, ...patch } : t) });
}

function report(okCount, total, verb) {
  if (okCount === total) {
    toast(`${verb}: ${okCount} card${okCount === 1 ? "" : "s"}`, "success");
  } else {
    toast(`${verb}: ${okCount} of ${total}. The rest didn't save in Trello; try again.`, "error");
  }
}

async function afterChange(el) {
  await runScheduler();
  // Re-render in place, keeping the chosen board and search text.
  const { projectId, search } = currentFilter(el);
  renderCatchup();
  const proj = el.querySelector("#catchup-filter-project");
  if (proj && [...proj.options].some(o => o.value === projectId)) proj.value = projectId;
  const srch = el.querySelector("#catchup-filter-search");
  if (srch) srch.value = search;
  applyFilters(el);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** This week's Friday (today if it's Friday; next Friday on a weekend). */
function thisFriday(now = new Date()) {
  const day = now.getDay(); // 0 Sun … 5 Fri, 6 Sat
  const diff = (5 - day + 7) % 7;
  return startOfDay(addDays(now, diff));
}

/** Parse a YYYY-MM-DD date input as a local date (not UTC). */
function parseDateInput(value) {
  if (!value) return null;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

function esc(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
