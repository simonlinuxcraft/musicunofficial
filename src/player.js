'use strict';

// Track state between the page, the mini player and Discord, plus the resume
// record that survives a restart.

const { ipcMain } = require('electron');
const store = require('./store');
const { sanitizeTrack, sanitizeResume, positionNow } = require('./pure');
const { createPresence } = require('./discord');

// Client ids are public. The override lets a fork use its own Discord application.
const DISCORD_CLIENT_ID = process.env.MUSICUNOFFICIAL_DISCORD_ID || '1528803144937635890';
// Keeps "quit today, back tomorrow" without reviving a session from weeks ago.
const MAX_RESUME_AGE = 7 * 24 * 3600 * 1000;
const MAX_RESUME_TRIES = 3;
// Background consumers react to events (play, pause, seek, track change); the
// poll only catches metadata, which a window on screen wants sooner.
const FAST_POLL = 1000;
const SLOW_POLL = 3000;
const COMMANDS = ['previous', 'playpause', 'play', 'pause', 'next', 'seek'];

let mainWc = () => null;
// Our own windows that show the track and send commands: mini player, hybrid UI.
let views = [];
// The poll interval in ms the consumers need right now, 0 for none.
let wanted = () => 0;
let onTrack = () => {};
let track = null;
let presence = null;
let lastResume = null;
let resuming = false;

const isView = (wc) => views.some((v) => v() === wc);

function setTrack(next) {
  track = next;
  // Fresher than the capture timer: a pause or a seek right before quitting. A new track
  // is captured instead: its list comes from the page, and the old one would load the
  // new track into the old queue.
  if (track && track.videoId && !track.ad && !resuming) {
    const { videoId, position, duration, playing, at } = track;
    if (lastResume && lastResume.videoId === videoId) remember({ ...lastResume, position, duration, playing, at });
    else capture();
  }
  for (const v of views) {
    const wc = v();
    if (wc) wc.send('track:update', track);
  }
  if (presence) presence.update(track);
  onTrack(track);
}

// From our views and from MPRIS; only the page can act on it.
function command(cmd, arg) {
  const wc = mainWc();
  if (!wc || !COMMANDS.includes(cmd)) return;
  if (cmd === 'seek' && !(typeof arg === 'number' && Number.isFinite(arg) && arg >= 0)) return;
  wc.send('player:command', cmd, cmd === 'seek' ? arg : undefined);
}

// The page only polls while something consumes the result: polling is most of the app's CPU.
function sync() {
  const wc = mainWc();
  if (!wc) return;
  const ms = wanted() || (presence && presence.ready ? SLOW_POLL : 0);
  wc.send('nowplaying:active', ms);
  if (!ms) setTrack(null);
}

// Pulled on a timer instead of riding the now playing pipeline, which is idle
// while nothing consumes the track.
function capture() {
  const wc = mainWc();
  // A crashed page takes the call and never answers.
  if (!wc || wc.isCrashed()) return;
  wc.mainFrame
    .executeJavaScript('window.__ytmSnapshot && window.__ytmSnapshot()')
    .then((snap) => {
      const r = sanitizeResume(snap);
      if (r && !resuming) remember(r);
    })
    .catch(() => {});
}

function remember(r) {
  lastResume = r;
  const s = store.settings.resume;
  const moved = () => (r.playing ? Date.now() - s.savedAt > 60000 : Math.abs(positionNow(r) - s.position) > 2);
  if (!s || s.tries || s.videoId !== r.videoId || s.list !== r.list || moved()) saveResume();
}

function takeResume() {
  const saved = store.settings.resume;
  if (!saved) return null;
  const tries = (saved.tries || 0) + 1;
  const fresh = typeof saved.savedAt === 'number' && Date.now() - saved.savedAt < MAX_RESUME_AGE;
  lastResume = fresh && tries <= MAX_RESUME_TRIES ? sanitizeResume(saved) : null;
  if (lastResume) store.settings.resume = { ...saved, tries };
  else delete store.settings.resume;
  store.saveSettings();
  resuming = !!lastResume;
  return lastResume;
}

// The last captured track at its projected position, or null.
function resumePoint() {
  if (!lastResume) return null;
  return {
    videoId: lastResume.videoId,
    list: lastResume.list,
    position: positionNow(lastResume),
    duration: lastResume.duration,
    savedAt: Date.now(),
  };
}

// Written synchronously at quit. Asking the renderer then could hang on a stuck page.
function saveResume() {
  const r = resumePoint();
  if (!r) return;
  store.settings.resume = r;
  store.saveSettings();
}

function setDiscord(on) {
  store.settings.richPresence = !!on;
  store.saveSettings();
  if (presence) {
    presence.setEnabled(store.settings.richPresence);
    if (store.settings.richPresence) presence.update(track);
  }
  sync();
}

function init(opts) {
  mainWc = opts.mainWc;
  views = opts.views;
  wanted = opts.wanted;
  onTrack = opts.onTrack || onTrack;
  presence = createPresence(DISCORD_CLIENT_ID, (m) => console.log('[discord] ' + m), sync);
  presence.setEnabled(store.settings.richPresence);
  setInterval(capture, 12000);
}

function stop() {
  if (presence) presence.setEnabled(false);
  saveResume();
}

// Only the main window reports playback and only our own views send commands.
ipcMain.on('nowplaying:update', (e, raw) => {
  if (e.sender === mainWc()) setTrack(sanitizeTrack(raw));
});

ipcMain.on('track:request', (e) => {
  if (isView(e.sender)) e.sender.send('track:update', track);
});

ipcMain.on('track:command', (e, cmd, arg) => {
  if (isView(e.sender)) command(cmd, arg);
});

module.exports = {
  init,
  stop,
  sync,
  setTrack,
  command,
  takeResume,
  resumePoint,
  setResuming: (on) => (resuming = on),
  setDiscord,
  FAST_POLL,
  SLOW_POLL,
  discordEnabled: () => store.settings.richPresence,
};
