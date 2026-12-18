/**
 * ui-utils.js — Shared UI helpers: modal, toast, form building
 */

// ─── Toast ───────────────────────────────────────────────────────────────────

export function toast(message, type = "info") {
  const container = document.getElementById("toast-container");
  const t = document.createElement("div");
  t.className = `toast toast-${type}`;
  t.textContent = message;
  container.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  setTimeout(() => {
    t.classList.remove("show");
    t.addEventListener("transitionend", () => t.remove());
  }, 3500);
}

// ─── Modal ───────────────────────────────────────────────────────────────────

let _onModalClose = null;

export function openModal(titleHtml, bodyHtml, onClose) {
  document.getElementById("modal-content").innerHTML =
    `<h2 class="modal-title">${titleHtml}</h2><div class="modal-body">${bodyHtml}</div>`;
  document.getElementById("modal-overlay").classList.remove("hidden");
  _onModalClose = onClose ?? null;
}

export function closeModal() {
  document.getElementById("modal-overlay").classList.add("hidden");
  document.getElementById("modal-content").innerHTML = "";
  if (_onModalClose) { _onModalClose(); _onModalClose = null; }
}

export function initModal() {
  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-overlay").addEventListener("click", e => {
    if (e.target === document.getElementById("modal-overlay")) closeModal();
  });
}

// ─── Priority badge ──────────────────────────────────────────────────────────

export function priorityBadge(priority) {
  const map = { high: "High", medium: "Medium", low: "Low" };
  return `<span class="badge badge-priority badge-${priority}">${map[priority] ?? priority}</span>`;
}

// ─── Status badge ────────────────────────────────────────────────────────────
// Only "active" (in progress) gets a badge; "todo" is the unmarked default.

export function statusBadge(status) {
  if (status === "active") return `<span class="badge badge-status badge-active">Active</span>`;
  if (status === "onhold") return `<span class="badge badge-status badge-onhold">On Hold</span>`;
  return "";
}

// ─── Date helpers ────────────────────────────────────────────────────────────

export function formatDate(date) {
  if (!date) return "—";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(date);
}

export function formatTime(date) {
  if (!date) return "";
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date);
}

/** Midnight (local time) on the day the given date falls in. */
export function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** The last instant (local time) of the day the given date falls in. */
export function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

/**
 * Due dates are whole days — the time component is ignored everywhere we ask
 * "is this late?". A task due today is not past due until tomorrow starts,
 * no matter what clock time is stored on the due date.
 */
export function isPastDue(due, now = new Date()) {
  if (!due) return false;
  return startOfDay(due) < startOfDay(now);
}

// ─── Planning window and catch-up pile ───────────────────────────────────────
// The scheduler only plans cards due inside the planning window. Cards whose
// due date is further out wait until they come into range, so they don't fill
// up the calendar months ahead of time.
export const PLAN_WINDOW_DAYS = 60;

// Cards overdue by more than this many days stop being auto-scheduled and wait
// in the Catch-up view, where each one can get a new date or be marked done.
export const CATCH_UP_DAYS = 14;

function toDate(val) {
  if (!val) return null;
  return val instanceof Date ? val : new Date(val);
}

/** End of the planning window (now + PLAN_WINDOW_DAYS). */
export function planHorizon(now = new Date()) {
  const h = new Date(now);
  h.setDate(h.getDate() + PLAN_WINDOW_DAYS);
  return h;
}

/** True when an open card's due date is past the planning window. */
export function isBeyondPlanWindow(task, now = new Date()) {
  if (!task || task.completed) return false;
  const due = toDate(task.dueDate);
  if (!due) return false;
  return startOfDay(due) > startOfDay(planHorizon(now));
}

/**
 * True when an open card is more than CATCH_UP_DAYS overdue and nobody has
 * placed it on the calendar by hand. These cards live in the Catch-up view
 * instead of being auto-scheduled into the first free hours.
 */
export function isCatchUp(task, now = new Date()) {
  if (!task || task.completed || task.manuallyScheduled) return false;
  const due = toDate(task.dueDate);
  if (!due) return false;
  const cutoff = startOfDay(now);
  cutoff.setDate(cutoff.getDate() - CATCH_UP_DAYS);
  return startOfDay(due) < cutoff;
}

export function isSameDay(a, b) {
  return a.getFullYear() === b.getFullYear() &&
         a.getMonth()    === b.getMonth()    &&
         a.getDate()     === b.getDate();
}

/** Local-time "YYYY-MM-DD" key for a Date — used to key one-off spot hours. */
export function dateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function startOfWeek(date) {
  const d = new Date(date);
  d.setDate(d.getDate() - d.getDay());
  return startOfDay(d);
}

export function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

// ─── Category color chip ─────────────────────────────────────────────────────

export function categoryChip(category) {
  if (!category) return "";
  return `<span class="category-chip" style="background:${category.color}20;color:${category.color};border-color:${category.color}40">${category.name}</span>`;
}

// ─── Confirm dialog ──────────────────────────────────────────────────────────

export function confirmAction(message) {
  return window.confirm(message);
}
