/*
 * YouTube Focus — content script (run_at: document_start)
 *
 * Responsibilities:
 *   1. Apply hiding only on the watch page (/watch), and as early as possible to
 *      avoid a flash of the full UI (FOUC). chrome.storage is async and unreadable
 *      at document_start, so we keep a synchronous mirror in the page's
 *      localStorage to set the class instantly, then reconcile with chrome.storage
 *      (the cross-tab source of truth). Re-evaluated on SPA navigation.
 *   2. Handle the toggle (shortcut / icon click) and sync state across tabs.
 *   3. Inject a button that shows/hides the video description (collapsed by
 *      default in focus mode); its open/closed state is remembered like focus.
 *
 * Hiding itself is pure CSS (hide.css). The locale-dependent Create button and
 * PocketTube's injected buttons are matched there too — Create via :has() on its
 * aria-label, "Tags"/"Add to group" via their wrapper classes — so no JS tagging
 * is needed.
 */

const FOCUS_CLASS = 'yt-focus-on'; // toggle class on <html>
const LS_KEY = 'ytFocusOn';        // localStorage mirror ('1' / '0')
const STORE_KEY = 'focusOn';       // chrome.storage.local source of truth (boolean)

// Description toggle: a second, independent on/off remembered the same way as
// focus mode. When focus is on, the description box is collapsed by default and
// an injected button flips .ytfocus-desc-on to reveal it.
const DESC_CLASS = 'ytfocus-desc-on'; // toggle class on <html>
const LS_DESC = 'ytFocusDescOn';      // localStorage mirror ('1' / '0')
const STORE_DESC = 'descOn';          // chrome.storage.local source of truth (boolean)
const DESC_BTN_ID = 'ytfocus-desc-toggle'; // id of the injected button

let focusOn = false;
let descOpen = false;

function isWatchPage() {
  return location.pathname === '/watch';
}

// Hiding only takes effect on the watch page. Browse pages (home, search,
// channel, subscriptions, …) are left untouched even when focus mode is on.
// `focusOn` is the global preference; the class is only added when both
// focusOn AND we're on /watch.
function render() {
  document.documentElement.classList.toggle(FOCUS_CLASS, focusOn && isWatchPage());
  // The description-open class only has a visible effect combined with the
  // focus class (see hide.css), so it's safe to mirror descOpen unconditionally.
  document.documentElement.classList.toggle(DESC_CLASS, descOpen);
}

// —— 1a. Apply the local mirror instantly, zero flash ——
try {
  focusOn = localStorage.getItem(LS_KEY) === '1';
  descOpen = localStorage.getItem(LS_DESC) === '1';
} catch (e) {
  /* localStorage may be unavailable in some contexts; fall back to false */
}
render();

// —— 1b. Reconcile with chrome.storage (consistent across tabs) ——
chrome.storage.local.get([STORE_KEY, STORE_DESC], (res) => {
  const stored = res[STORE_KEY];
  if (typeof stored === 'boolean') {
    setLocalState(stored);
  } else {
    // First run: write the current state into the source of truth
    chrome.storage.local.set({ [STORE_KEY]: focusOn });
  }

  const storedDesc = res[STORE_DESC];
  if (typeof storedDesc === 'boolean') setDescState(storedDesc);
  // No first-run write for descOpen: its default (collapsed) is fine and it
  // gets persisted the first time the user clicks the toggle.
});

function setLocalState(on) {
  const was = focusOn;
  focusOn = on;
  try {
    localStorage.setItem(LS_KEY, on ? '1' : '0');
  } catch (e) {
    /* ignore */
  }
  render();
  // Turning focus on (while on /watch) needs the description button injected;
  // turning it off removes it. ensureDescToggle handles both.
  ensureDescToggleSoon();
  // Theater layout is tied to focus mode, but only on the on/off *transition*:
  // entering focus forces theater (full-width player suits the hidden sidebar),
  // leaving focus reverts to default view (sidebar returns to its usual spot).
  // Gating on the transition (not just `on`) means a same-value reconcile /
  // cross-tab sync, or a plain load with focus off, never touches the layout —
  // so we don't fight a user who keeps theater on outside focus mode.
  if (on && !was) applyTheaterSoon(true);
  else if (!on && was) applyTheaterSoon(false);
}

function setDescState(on) {
  descOpen = on;
  try {
    localStorage.setItem(LS_DESC, on ? '1' : '0');
  } catch (e) {
    /* ignore */
  }
  render();
  updateDescBtn();
  // Showing the description should reveal the full text in one click, so also
  // expand YouTube's own inline expander (which still starts collapsed).
  if (on) expandNativeDescriptionSoon();
}

// Toggle initiated by this tab: update the source of truth ->
// storage.onChanged then syncs every other tab.
function toggleFocus() {
  const next = !focusOn;
  setLocalState(next);
  chrome.storage.local.set({ [STORE_KEY]: next });
}

// Show/hide the description; remembered across videos and tabs like focus mode.
function toggleDesc() {
  const next = !descOpen;
  setDescState(next);
  chrome.storage.local.set({ [STORE_DESC]: next });
}

// —— 3. Toggle message from background (shortcut / icon click) ——
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'toggle-focus') toggleFocus();
});

// —— 3b. Cross-tab sync ——
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[STORE_KEY]) {
    const on = changes[STORE_KEY].newValue;
    if (on !== focusOn) setLocalState(on);
  }
  if (changes[STORE_DESC]) {
    const on = changes[STORE_DESC].newValue;
    if (on !== descOpen) setDescState(on);
  }
});

// —— 3c. Page-level shortcut fallback (Alt+Shift+F) ——
// chrome.commands requires the shortcut to be registered in Chrome, which can be
// left unassigned or conflict with another binding. This page listener makes
// Alt+Shift+F work on YouTube out of the box. e.code (not e.key) is used so it's
// independent of macOS Option-key remapping. When the command IS registered,
// Chrome consumes the combo before it reaches the page, so this won't double-fire.
window.addEventListener(
  'keydown',
  (e) => {
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyF') {
      e.preventDefault();
      toggleFocus();
    }
  },
  true
);

// —— 3d. Re-evaluate on SPA navigation ——
// YouTube is a single-page app: moving between a video and a channel doesn't
// reload. On each route change we re-apply/remove hiding. (The Create button is
// hidden purely in CSS via :has(), so no per-navigation re-tagging is needed.)
// yt-navigate-finish is YouTube's own post-nav event; popstate covers
// back/forward.
function onNavigate() {
  render();
  ensureDescToggleSoon();
  // A new video's inline expander starts collapsed; if the description is meant
  // to be open, expand it fully again.
  if (descOpen) expandNativeDescriptionSoon();
  // Re-apply theater on each new watch page while focused (YouTube can reset it
  // across navigations). When focus is off we leave the layout alone, so a user
  // who manually chose theater isn't fought.
  if (focusOn) applyTheaterSoon(true);
}
window.addEventListener('yt-navigate-finish', onNavigate);
window.addEventListener('popstate', onNavigate);

/* ------------------------------------------------------------------ *
 * Description toggle button
 * ------------------------------------------------------------------ *
 * In focus mode the video description box (#description in ytd-watch-metadata)
 * is collapsed by default — hide.css hides it unless <html> also carries
 * .ytfocus-desc-on. We inject a small button where the description would be;
 * clicking it flips that class via toggleDesc(). The open/closed state is
 * persisted (STORE_DESC) so it's remembered across videos, reloads and tabs.
 */

function updateDescBtn() {
  const btn = document.getElementById(DESC_BTN_ID);
  if (!btn) return;
  btn.textContent = descOpen ? 'Hide description' : 'Show description';
  btn.setAttribute('aria-expanded', descOpen ? 'true' : 'false');
}

function ensureDescToggle() {
  // Only relevant on the watch page while focus mode is on. Otherwise drop any
  // stale button (e.g. after toggling focus off or navigating away).
  if (!(focusOn && isWatchPage())) {
    const stale = document.getElementById(DESC_BTN_ID);
    if (stale) stale.remove();
    return;
  }
  if (document.getElementById(DESC_BTN_ID)) {
    updateDescBtn();
    return;
  }
  const meta = document.querySelector('ytd-watch-metadata');
  const desc = meta && meta.querySelector('#description');
  if (!desc) return; // metadata not ready yet — ensureDescToggleSoon() retries

  const btn = document.createElement('button');
  btn.id = DESC_BTN_ID;
  btn.type = 'button';
  btn.addEventListener('click', toggleDesc);
  // Place the button right where the description sits, so it reads as an
  // inline "expand the description" control.
  desc.parentNode.insertBefore(btn, desc);
  updateDescBtn();
}

// ytd-watch-metadata renders a moment after a navigation, so retry briefly
// until the button lands (or we've left the watch page / focus is off).
let descToggleTimer = null;
function ensureDescToggleSoon() {
  clearTimeout(descToggleTimer);
  let tries = 0;
  (function attempt() {
    ensureDescToggle();
    const done =
      document.getElementById(DESC_BTN_ID) || !(focusOn && isWatchPage());
    if (done || tries++ > 40) return;
    descToggleTimer = setTimeout(attempt, 150); // up to ~6s
  })();
}

// Expand YouTube's own inline description expander so the full text shows in a
// single click. #expand (the native "...more" button) carries a locale-neutral
// id and is `hidden` once the description is already expanded, so clicking it
// only when visible is idempotent.
function expandNativeDescription() {
  const meta = document.querySelector('ytd-watch-metadata');
  const expand = meta && meta.querySelector('#description #expand');
  if (!expand) return false; // expander not rendered yet — keep retrying
  if (!expand.hidden) expand.click();
  return true; // settled (expanded now, or nothing to expand)
}

// The expander renders a moment after navigation, so retry briefly until it's
// expanded (or the description is no longer meant to be open).
let descExpandTimer = null;
function expandNativeDescriptionSoon() {
  clearTimeout(descExpandTimer);
  let tries = 0;
  (function attempt() {
    if (!(focusOn && isWatchPage() && descOpen)) return;
    if (expandNativeDescription() || tries++ > 40) return;
    descExpandTimer = setTimeout(attempt, 150); // up to ~6s
  })();
}

/* ------------------------------------------------------------------ *
 * Theater mode
 * ------------------------------------------------------------------ *
 * Focus mode hides the right-hand sidebar (#secondary). In YouTube's default
 * layout that leaves a wide empty gutter beside the player; theater layout
 * (full-width player) fits the focused view much better. Theater is controlled
 * by the boolean `theater` attribute on <ytd-watch-flexy>, toggled by the
 * player's size button. We drive it by clicking that real button rather than
 * setting the attribute: the layout derives from YouTube's internal state, so a
 * manually-set attribute wouldn't re-flow the page and could be dropped on
 * re-render — whereas a click goes through YouTube's own toggle (and persists
 * the preference, like a manual click would).
 */

// Make the watch page's theater state match `want` by clicking the size button
// once — only if current != want, so it's idempotent (no double-toggle). The
// player chrome renders a moment after navigation, so retry briefly until both
// <ytd-watch-flexy> and the size button exist, then act a single time and stop.
// It does NOT keep enforcing afterwards, so it never fights a manual change.
let theaterTimer = null;
function applyTheaterSoon(want) {
  clearTimeout(theaterTimer);
  let tries = 0;
  (function attempt() {
    if (!isWatchPage()) return;
    const flexy = document.querySelector('ytd-watch-flexy');
    // Scope the button under flexy so a miniplayer's size button can't be hit.
    const btn = flexy && flexy.querySelector('.ytp-size-button');
    if (flexy && btn) {
      if (flexy.hasAttribute('theater') !== want) btn.click();
      return; // settled: already matched, or clicked once
    }
    if (tries++ > 40) return; // ~6s; player never appeared
    theaterTimer = setTimeout(attempt, 150);
  })();
}

ensureDescToggleSoon();
// Initial load: if focus is already on (e.g. restored from a previous session),
// bring the watch page up in theater. Focus off → leave the layout untouched.
if (focusOn) applyTheaterSoon(true);
