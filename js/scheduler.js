/**
 * scheduler.js — Scheduling logic
 *
 * Strategy: "Latest possible" placement with soft due-date fallback
 * For each schedulable task (sorted by priority then due date):
 *   1. Respect start date strictly — never schedule before task.startDate, read
 *      as a whole day (the task opens up at the start of that day).
 *   2. Try to place the task as late as possible before its due date.
 *   3. If there is not enough capacity before the due date, find the earliest
 *      available slot AFTER the due date (up to the 60-day horizon) and
 *      schedule there — the task is marked "late" but still gets a slot.
 *   4. Only warn (unschedulable) if truly no slot exists anywhere.
 *
 * Two kinds of card are left off the calendar on purpose:
 *   - Cards due after the 60-day planning window. They get planned once
 *     their due date comes into range, instead of filling the window now.
 *   - Catch-up cards: more than CATCH_UP_DAYS overdue. These wait in the
 *     Catch-up view for a new date or a "done", instead of taking the first
 *     free hours ahead of the work that's actually due.
 *
 * Scheduling metadata is persisted via saveSchedMeta (localStorage) since
 * tasks live in Trello rather than Firestore.
 */

import { fromTs } from "./db.js";
import { saveSchedMeta } from "./trello.js";
import { getState, setState } from "./store.js";
import { dateKey, startOfDay, endOfDay, planHorizon, isBeyondPlanWindow, isCatchUp } from "./ui-utils.js";

const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 };

/**
 * Build a list of available time slots for a given date range.
 * @param {Date}   from
 * @param {Date}   to
 * @param {object} workingHours — { 0: null | {start,end}, 1: ..., ... }
 * @param {Array}  busyBlocks   — [{ start: Date, end: Date }, ...]
 * @param {object} spotHours    — { "YYYY-MM-DD": [{start,end}, ...] } one-off windows
 * @returns {Array<{start:Date, end:Date, freeMinutes:number, dayBusy:Array}>}
 */
export function buildAvailableSlots(from, to, workingHours, busyBlocks = [], spotHours = {}) {
  const slots  = [];
  const cursor = startOfDay(from);
  const end    = startOfDay(to);

  while (cursor <= end) {
    const dayIntervals = getDayIntervals(cursor, workingHours, spotHours);

    for (const iv of dayIntervals) {
      // Never schedule before `from` (e.g. don't place in the past)
      const dayStart = new Date(Math.max(iv.start.getTime(), from.getTime()));
      const dayEnd   = iv.end;
      if (dayStart >= dayEnd) continue; // fully clipped out

      const dayBusy = busyBlocks
        .filter(b => b.start < dayEnd && b.end > dayStart)
        .map(b => ({
          start: b.start < dayStart ? dayStart : b.start,
          end:   b.end   > dayEnd   ? dayEnd   : b.end,
        }));

      const freeMinutes = freeTimeInDay(dayStart, dayEnd, dayBusy);
      slots.push({ date: new Date(cursor), start: dayStart, end: dayEnd, dayBusy, freeMinutes });
    }

    cursor.setDate(cursor.getDate() + 1);
  }
  return slots;
}

/**
 * Topologically sort tasks so that every blocker appears before the tasks
 * that depend on it. Within the same dependency level, tasks are ordered by
 * priority then due date. Cycles are broken by skipping the back-edge.
 */
function topoSort(tasks) {
  const taskMap = new Map(tasks.map(t => [t.id, t]));
  const visited = new Set();
  const inStack = new Set(); // cycle detection
  const result  = [];

  function visit(task) {
    if (visited.has(task.id)) return;
    if (inStack.has(task.id)) return; // back-edge — skip to break cycle
    inStack.add(task.id);
    for (const blockerId of task.blockerIds ?? []) {
      const blocker = taskMap.get(blockerId);
      if (blocker) visit(blocker);
    }
    inStack.delete(task.id);
    visited.add(task.id);
    result.push(task);
  }

  // Seed in priority + due-date order so tiebreaking is stable and meaningful.
  // Due dates compare by day only, matching how the rest of the app reads them:
  // two tasks due the same day tie here regardless of any time stored on them,
  // and a stable sort then leaves them in their existing relative order.
  const seeded = [...tasks].sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority] ?? 1;
    const pb = PRIORITY_ORDER[b.priority] ?? 1;
    if (pa !== pb) return pa - pb;
    const da = startOfDay(fromTs(a.dueDate) ?? new Date(9999, 0));
    const db = startOfDay(fromTs(b.dueDate) ?? new Date(9999, 0));
    return da - db;
  });
  for (const task of seeded) visit(task);
  return result;
}

/**
 * Schedule all unscheduled schedulable tasks.
 * Persists scheduling metadata to localStorage via saveSchedMeta.
 * Returns { scheduled: [...], warnings: [...] }
 */
export async function runScheduler() {
  const { settings, calendarEvents, tasks: allTasks } = getState();
  const workingHours = settings?.workingHours ?? defaultWorkingHours();
  const spotHours    = settings?.spotHours ?? {};
  const busyBlocks   = calendarEvents.map(e => ({
    start: new Date(e.start),
    end:   new Date(e.end),
  }));

  // Include all incomplete, non-manually-scheduled tasks — even those with unfinished
  // blockers. Topological ordering ensures a blocker is always scheduled before the
  // tasks that depend on it, and the earliest-start logic below enforces that a
  // dependent task cannot begin before its blocker's scheduled end time.
  const now     = new Date();
  const horizon = planHorizon(now); // look 60 days ahead

  const incomplete = allTasks.filter(t => !t.completed && !t.manuallyScheduled);

  // Cards due after the planning window, and catch-up cards (long overdue),
  // stay off the calendar. Clear any slot an earlier run gave them so stale
  // blocks don't linger in the weekly and daily views.
  const skipped  = incomplete.filter(t => isBeyondPlanWindow(t, now) || isCatchUp(t, now));
  const skipIds  = new Set(skipped.map(t => t.id));
  const tasks    = topoSort(incomplete.filter(t => !skipIds.has(t.id)));

  // Build a mutable occupied list (already-scheduled tasks count as busy)
  const occupied = []; // { start: Date, end: Date }

  // Cards you dragged into a slot keep that slot, so nothing else is
  // stacked on top of them.
  for (const t of allTasks) {
    if (t.completed || !t.manuallyScheduled) continue;
    const blocks = Array.isArray(t.scheduledBlocks) && t.scheduledBlocks.length
      ? t.scheduledBlocks
      : [{ start: t.scheduledStart, end: t.scheduledEnd }];
    for (const b of blocks) {
      const start = fromTs(b.start);
      const end   = fromTs(b.end);
      if (start && end && end > start) occupied.push({ start, end });
    }
  }

  const scheduled = [];
  const late      = []; // scheduled, but past due date
  const warnings  = []; // truly could not be placed anywhere

  // Track updated tasks to batch into a single setState call
  const updatedMeta = {}; // taskId → { scheduledStart, scheduledEnd }

  const cleared = {
    scheduledStart:           null,
    scheduledEnd:             null,
    scheduledBlocks:          null,
    schedUnschedulable:       false,
    schedUnschedulableReason: null,
  };
  for (const task of skipped) {
    if (task.scheduledStart || task.scheduledBlocks || task.schedUnschedulable) {
      saveSchedMeta(task.id, cleared);
      updatedMeta[task.id] = { ...cleared };
    }
  }

  for (const task of tasks) {
    if (!task.dueDate) continue; // can't schedule without a due date

    // Ignore the time component on due dates — treat as end-of-day.
    const due        = endOfDay(fromTs(task.dueDate));
    const neededMins = (task.estimatedHours ?? 1) * 60;

    // Earliest start = max(now, task.startDate, scheduled end of every unfinished blocker).
    // Start dates are whole days like due dates, so the task opens up at the start of its
    // start day — the `now` clamp still keeps it from being placed in the past.
    // Because tasks are processed in topological order, any blocker in our task list will
    // already have an entry in updatedMeta by the time we reach this task.
    let earliestMs = task.startDate
      ? Math.max(startOfDay(task.startDate).getTime(), now.getTime())
      : now.getTime();
    for (const blockerId of task.blockerIds ?? []) {
      const blockerEnd = updatedMeta[blockerId]?.scheduledEnd;
      if (blockerEnd) earliestMs = Math.max(earliestMs, blockerEnd.getTime());
    }
    const earliest = new Date(earliestMs);

    const rangeEnd   = due < horizon ? due : horizon;
    const rangeStart = earliest < rangeEnd ? earliest : rangeEnd;

    const busyNow = [...busyBlocks, ...occupied];
    const slots   = buildAvailableSlots(rangeStart, rangeEnd, workingHours, busyNow, spotHours);

    // ── Pass 1: single contiguous block before due date ───────────────────────
    let placedBlocks = null;
    const single = placeLatest(slots, neededMins, due);
    if (single) placedBlocks = [single];

    // ── Pass 1.5: split across multiple slots before due date ─────────────────
    if (!placedBlocks) {
      const split = placeSplit(slots, neededMins);
      if (split) placedBlocks = split;
    }

    // ── Pass 2: soft due date — earliest slot(s) after due date ───────────────
    let isLate = false;
    if (!placedBlocks) {
      const extStart  = new Date(Math.max(due.getTime(), earliest.getTime()));
      const lateSlots = buildAvailableSlots(extStart, horizon, workingHours, busyNow, spotHours);
      const lateSingle = placeEarliest(lateSlots, neededMins);
      if (lateSingle) {
        placedBlocks = [lateSingle];
        isLate = true;
      } else {
        const lateSplit = placeSplit(lateSlots, neededMins, 30, true /* forward */);
        if (lateSplit) { placedBlocks = lateSplit; isLate = true; }
      }
      if (isLate) late.push(task);
    }

    if (placedBlocks) {
      const firstBlock = placedBlocks[0];
      const lastBlock  = placedBlocks[placedBlocks.length - 1];
      const metaPatch = {
        scheduledStart:     firstBlock.start.toISOString(),
        scheduledEnd:       lastBlock.end.toISOString(),
        scheduledBlocks:    placedBlocks.length > 1
          ? placedBlocks.map(b => ({ start: b.start.toISOString(), end: b.end.toISOString() }))
          : null,
        schedUnschedulable: false,
      };
      saveSchedMeta(task.id, metaPatch);
      for (const b of placedBlocks) occupied.push(b);
      updatedMeta[task.id] = {
        scheduledStart:     firstBlock.start,
        scheduledEnd:       lastBlock.end,
        scheduledBlocks:    placedBlocks.length > 1 ? placedBlocks : null,
        schedUnschedulable: false,
      };
      scheduled.push({ task, placed: firstBlock });
    } else {
      // Diagnose why placement failed so the UI can surface a useful hint.
      let schedUnschedulableReason;
      if (earliest > horizon) {
        // A blocker's scheduled end pushed the earliest start past the 60-day window.
        schedUnschedulableReason = "blocker_beyond_horizon";
      } else if ((task.blockerIds ?? []).some(bid => updatedMeta[bid]?.schedUnschedulable)) {
        // At least one blocker couldn't be placed, so this task can't be either.
        schedUnschedulableReason = "blocker_unschedulable";
      } else {
        // Simply not enough free working time in the 60-day window.
        schedUnschedulableReason = "no_capacity";
      }
      saveSchedMeta(task.id, { schedUnschedulable: true, schedUnschedulableReason });
      updatedMeta[task.id] = { ...updatedMeta[task.id], schedUnschedulable: true, schedUnschedulableReason };
      warnings.push(task);
    }
  }

  // Update the in-memory store in one pass
  if (Object.keys(updatedMeta).length) {
    const updated = allTasks.map(t =>
      updatedMeta[t.id] ? { ...t, ...updatedMeta[t.id] } : t
    );
    setState({ tasks: updated });
  }

  return { scheduled, late, warnings };
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function placeLatest(slots, neededMins, due) {
  // Try from the last day backward
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    const available = buildFreeIntervals(slot.start, slot.end, slot.dayBusy);
    // Try from end of each free interval
    for (let j = available.length - 1; j >= 0; j--) {
      const interval = available[j];
      const duration = (interval.end - interval.start) / 60000; // minutes
      if (duration >= neededMins) {
        // Place at latest possible moment within interval
        const end   = interval.end > due ? due : interval.end;
        const start = new Date(end.getTime() - neededMins * 60000);
        if (start >= interval.start) {
          return { start, end };
        }
      }
    }
  }
  return null;
}

/**
 * Split a task across multiple free intervals.
 * forward=false (default): latest-possible, working backwards through slots.
 * forward=true: earliest-possible, working forwards through slots.
 * Skips any free interval shorter than minChunkMins to avoid tiny fragments.
 * Returns chronologically-sorted [{start,end}] or null if fully unplaceable.
 */
function placeSplit(slots, neededMins, minChunkMins = 30, forward = false) {
  const blocks    = [];
  let remaining   = neededMins;
  const slotsIter = forward ? slots : [...slots].reverse();

  for (const slot of slotsIter) {
    if (remaining <= 0) break;
    const available  = buildFreeIntervals(slot.start, slot.end, slot.dayBusy);
    const intervals  = forward ? available : [...available].reverse();

    for (const interval of intervals) {
      if (remaining <= 0) break;
      const duration = (interval.end - interval.start) / 60000;
      if (duration < minChunkMins) continue; // too small — skip

      const chunkMins = Math.min(remaining, duration);
      const start = forward
        ? new Date(interval.start)
        : new Date(interval.end.getTime() - chunkMins * 60000);
      const end = forward
        ? new Date(interval.start.getTime() + chunkMins * 60000)
        : new Date(interval.end);
      blocks.push({ start, end });
      remaining -= chunkMins;
    }
  }

  return remaining <= 0 ? blocks.sort((a, b) => a.start - b.start) : null;
}

/** Place as early as possible — used when scheduling past the due date. */
function placeEarliest(slots, neededMins) {
  for (const slot of slots) {
    const available = buildFreeIntervals(slot.start, slot.end, slot.dayBusy);
    for (const interval of available) {
      const duration = (interval.end - interval.start) / 60000;
      if (duration >= neededMins) {
        const start = interval.start;
        const end   = new Date(start.getTime() + neededMins * 60000);
        if (end <= interval.end) return { start, end };
      }
    }
  }
  return null;
}

/**
 * Working intervals available on a specific date: the recurring weekly working
 * hours for that day-of-week, PLUS any one-off "spot hours" the user added for
 * that exact date. Overlapping/adjacent intervals are merged so free time is
 * never double-counted. This is what lets a normally-off day (e.g. a Saturday)
 * still receive scheduled work when spot hours are set for it.
 */
function getDayIntervals(date, workingHours, spotHours = {}) {
  const intervals = [];

  const dow = date.getDay();
  const wh  = workingHours[dow];
  if (wh) intervals.push({ start: parseTime(date, wh.start), end: parseTime(date, wh.end) });

  const spots = spotHours[dateKey(date)] ?? [];
  for (const s of spots) {
    if (!s?.start || !s?.end) continue;
    const start = parseTime(date, s.start);
    const end   = parseTime(date, s.end);
    if (end > start) intervals.push({ start, end });
  }

  return mergeIntervals(intervals);
}

/** Sort by start and merge overlapping/adjacent [{start,end}] Date intervals. */
function mergeIntervals(intervals) {
  if (intervals.length <= 1) return intervals;
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur  = sorted[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function buildFreeIntervals(dayStart, dayEnd, busyBlocks) {
  const sorted = [...busyBlocks].sort((a, b) => a.start - b.start);
  const free = [];
  let cursor = dayStart;
  for (const b of sorted) {
    if (b.start > cursor) free.push({ start: cursor, end: b.start });
    if (b.end > cursor) cursor = b.end;
  }
  if (cursor < dayEnd) free.push({ start: cursor, end: dayEnd });
  return free;
}

function freeTimeInDay(dayStart, dayEnd, busyBlocks) {
  const intervals = buildFreeIntervals(dayStart, dayEnd, busyBlocks);
  return intervals.reduce((sum, i) => sum + (i.end - i.start) / 60000, 0);
}

function parseTime(date, timeStr) {
  const [h, m] = timeStr.split(":").map(Number);
  const d = new Date(date);
  d.setHours(h, m, 0, 0);
  return d;
}

function defaultWorkingHours() {
  return {
    0: null,
    1: { start: "09:00", end: "17:00" },
    2: { start: "09:00", end: "17:00" },
    3: { start: "09:00", end: "17:00" },
    4: { start: "09:00", end: "17:00" },
    5: { start: "09:00", end: "17:00" },
    6: null,
  };
}
