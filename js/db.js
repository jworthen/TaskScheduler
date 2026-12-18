/**
 * db.js — Local settings store (localStorage)
 *
 * Previously backed by Firestore. Now uses localStorage since all task and
 * project data comes directly from the Trello API.
 *
 * fromTs / toTs are kept as generic date-coercion helpers for compatibility
 * with views that were originally written against the Firestore data model.
 */

// ─── Date utilities ───────────────────────────────────────────────────────────

/** Coerce a Firestore Timestamp, ISO string, or JS Date → JS Date (or null). */
export function fromTs(val) {
  if (!val) return null;
  if (val instanceof Date) return val;
  // Firestore Timestamp shape: { seconds, nanoseconds }
  if (typeof val === "object" && val.seconds !== undefined)
    return new Date(val.seconds * 1000 + (val.nanoseconds ?? 0) / 1e6);
  return new Date(val);
}

/** Coerce a value to a JS Date (or null). Lightweight alias kept for compat. */
export function toTs(val) {
  if (!val) return null;
  return val instanceof Date ? val : new Date(val);
}

// ─── Default settings ─────────────────────────────────────────────────────────

const DEFAULT_WORKING_HOURS = {
  0: null,
  1: { start: "09:00", end: "17:00" },
  2: { start: "09:00", end: "17:00" },
  3: { start: "09:00", end: "17:00" },
  4: { start: "09:00", end: "17:00" },
  5: { start: "09:00", end: "17:00" },
  6: null,
};

// ─── Settings (localStorage) ──────────────────────────────────────────────────

const SETTINGS_KEY = "ts_settings";

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return {
    workingHours:      DEFAULT_WORKING_HOURS,
    calendarConnected: false,
  };
}

export function saveSettings(patch) {
  const current = loadSettings();
  const updated  = { ...current, ...patch };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(updated));
  return updated;
}

/**
 * watchSettings — kept for API compatibility with main.js.
 * Calls cb once synchronously with the current settings; returns a no-op unsubscribe.
 */
export function watchSettings(cb) {
  cb(loadSettings());
  return () => {};
}

// ─── Board selection ──────────────────────────────────────────────────────────
//
// Settings keep the boards you turned OFF (disabledBoardIds), so a board you
// make later is on by default. Older versions kept the boards you turned ON
// (enabledBoardIds), which left every new board off until you ticked it.

/** Trello ids start with the creation time in seconds (8 hex digits). */
function trelloIdCreatedMs(id) {
  const secs = parseInt(String(id ?? "").slice(0, 8), 16);
  return Number.isFinite(secs) ? secs * 1000 : 0;
}

/**
 * Turn an old "boards turned on" list into a "boards turned off" list.
 * A board that isn't on the old list stays off only if it is older than the
 * newest board on that list, since a newer one was most likely made after the
 * list was saved. Returns the disabled ids, or null when there's nothing to migrate.
 */
export function migrateBoardSelection(settings, allBoards) {
  if (Array.isArray(settings?.disabledBoardIds)) return null;
  const enabled = settings?.enabledBoardIds;
  if (!enabled?.length || !allBoards?.length) return null;
  const newestEnabledMs = Math.max(...enabled.map(trelloIdCreatedMs));
  return allBoards
    .filter(b => !enabled.includes(b.id) && trelloIdCreatedMs(b.id) <= newestEnabledMs)
    .map(b => b.id);
}

/** True when a board's cards should be loaded. */
export function isBoardEnabled(boardId, settings) {
  if (Array.isArray(settings?.disabledBoardIds)) {
    return !settings.disabledBoardIds.includes(boardId);
  }
  const enabled = settings?.enabledBoardIds;
  return !enabled?.length || enabled.includes(boardId);
}
