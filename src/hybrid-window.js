'use strict';

// Our own UI. The YouTube Music page plays in a view inside this window (src/main-window.js).

const { app, BrowserWindow, ipcMain, net, screen, shell } = require('electron');
const path = require('path');
const mainWindow = require('./main-window');
const player = require('./player');
const store = require('./store');
const page = require('./page');
const sleep = require('./sleep');
const tray = require('./tray');
const lastfm = require('./lastfm');
const update = require('./update');
const autostart = require('./autostart');
const pure = require('./pure');
const { bindKeys } = require('./keys');

const { APP_TITLE, parseItems, BROWSE_ID } = pure;

const ROOT = path.join(__dirname, '..');
const DEFAULT_SIZE = { width: 1100, height: 760 };
// What the UI may do through the player bar; MPRIS has its own set-to-state actions.
const UI_ACTIONS = ['shuffle', 'repeat', 'mute', 'like', 'dislike', 'volume', 'avSong', 'avVideo', 'skipAd'];

let win = null;
let actions = null;
let saveTimer = null;
let playerWc = null;

const alive = () => !!win && !win.isDestroyed();
const fromUs = (e) => alive() && e.sender === win.webContents;

// YouTube Music's own sign-in link, which comes back to its start page.
const SIGN_IN =
  'https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&uilel=3&passive=true&continue=' +
  encodeURIComponent('https://www.youtube.com/signin?action_handle_signin=true&app=desktop&next=https%3A%2F%2Fmusic.youtube.com%2F');

// On a consent or sign-in page instead of YouTube Music: the UI shows it until the site is back.
let playerAway = false;

function onPlayerNavigate(e, url) {
  playerAway = !pure.onSite(url);
  if (playerAway && alive()) win.webContents.send('hybrid:player-away');
}

// The player page finished loading YouTube Music itself; a view that failed meanwhile can try again.
function onPlayerLoad() {
  qualityFor = null;
  if (alive() && !playerAway && !mainWindow.loadFailed()) win.webContents.send('hybrid:player-ready');
}

// Size and maximised state survive a restart. Wayland ignores the position, X11 restores it.
function loadBounds() {
  // window-state.json is where the YouTube Music window kept them before this UI.
  const b = store.settings.hybridBounds || store.read('window-state.json');
  if (!b || !Number.isInteger(b.width) || !Number.isInteger(b.height)) return { ...DEFAULT_SIZE };
  // A spot on a display that is gone is dropped; the size stays.
  const placed = Number.isInteger(b.x) && Number.isInteger(b.y) && pure.onDisplays(b, screen.getAllDisplays().map((d) => d.workArea));
  return placed ? b : { width: b.width, height: b.height, maximized: b.maximized };
}

function saveBounds() {
  clearTimeout(saveTimer);
  if (!alive() || !win.isVisible() || win.isMinimized()) return;
  store.settings.hybridBounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
  store.saveSettings();
}

// resize and move fire continuously while dragging, and the write is synchronous.
function scheduleSaveBounds() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveBounds, 400);
}

function create(opts) {
  actions = opts;
  const b = loadBounds();
  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    minWidth: 480,
    minHeight: 400,
    backgroundColor: '#00000000',
    transparent: true,
    // Window buttons live in the page header (hybrid/index.html).
    frame: false,
    show: !opts.hidden,
    title: APP_TITLE,
    icon: path.join(ROOT, 'icon.png'),
    webPreferences: {
      preload: path.join(ROOT, 'hybrid', 'preload.js'),
    },
  });
  // Maximising would show a window that starts in the tray.
  if (b.maximized && !opts.hidden) win.maximize();
  else if (b.maximized) win.once('show', () => win.maximize());
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(ROOT, 'hybrid', 'index.html'));

  // A file dropped on the window would otherwise replace the UI and inherit its preload.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // A frameless window without its page has no buttons left; bring the page back.
  const mayReload = pure.rateLimit(3, 60000);
  win.webContents.on('render-process-gone', (e, d) => {
    console.log('[ui] renderer gone: ' + d.reason);
    if (d.reason !== 'clean-exit') setTimeout(() => alive() && win.webContents.reload(), mayReload() ? 1000 : 60000);
  });

  bindKeys(win.webContents, 'uiZoom', opts.openMini);

  const sendMax = () => alive() && win.webContents.send('hybrid:maximized', win.isMaximized());
  win.on('maximize', sendMax);
  win.on('unmaximize', sendMax);
  const sendFull = () => alive() && win.webContents.send('hybrid:fullscreen', win.isFullScreen());
  win.on('enter-full-screen', sendFull);
  win.on('leave-full-screen', sendFull);
  win.webContents.on('did-finish-load', sendMax);
  // The page may have reached a consent page before this UI finished loading.
  win.webContents.on('did-finish-load', () => playerAway && win.webContents.send('hybrid:player-away'));
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, scheduleSaveBounds);

  // The page only reports the track while this window can show it.
  for (const ev of ['show', 'hide', 'minimize', 'restore']) win.on(ev, () => player.sync());

  mainWindow.attach(win);
  playerWc = mainWindow.webContents();
  if (playerWc) {
    playerWc.on('dom-ready', onPlayerLoad);
    playerWc.on('did-navigate', onPlayerNavigate);
  }

  // Without a tray, hiding would leave the app running with both windows invisible.
  win.on('close', (e) => {
    saveBounds();
    e.preventDefault();
    (store.settings.closeQuits === true ? Promise.resolve(false) : opts.canHide()).then((hide) => {
      if (!alive()) return;
      if (hide) win.hide();
      else app.quit();
    });
  });
}

function show() {
  if (!alive()) return;
  win.show();
  win.focus();
}

function hide() {
  if (alive()) win.hide();
}

function destroy() {
  if (playerWc && !playerWc.isDestroyed()) {
    playerWc.removeListener('dom-ready', onPlayerLoad);
    playerWc.removeListener('did-navigate', onPlayerNavigate);
  }
  playerWc = null;
  if (alive()) win.destroy();
  win = null;
}

function settings() {
  return {
    language: store.settings.language || 'system',
    notify: store.settings.notify === true,
    richPresence: player.discordEnabled(),
    syncedLyrics: store.settings.syncedLyrics !== false,
    miniLyrics: store.settings.miniLyrics === true,
    videoQuality: store.settings.videoQuality || 'auto',
    autostart: autostart.get(),
    closeQuits: store.settings.closeQuits === true,
    sleep: sleep.state(),
    lastfm: lastfm.state(),
    update: update.state(),
  };
}

const EMPTY_PAGE = { items: [], sections: [], shuffle: null, next: null, library: null, subscribe: null, own: null, header: null, chips: [] };

// params pick a chip or a shelf's full list; they come from an earlier answer and are checked again here.
const withParams = (body, params) => (typeof params === 'string' && pure.PAGE_PARAMS.test(params) ? { ...body, params } : body);

ipcMain.handle('hybrid:browse', (e, id, params) => {
  if (!fromUs(e) || typeof id !== 'string' || !BROWSE_ID.test(id)) return EMPTY_PAGE;
  return page
    .innertube('/browse', withParams({ browseId: id }, params))
    .then(parseItems)
    .then((p) => (p.own && id.startsWith('VL') ? { ...p, own: { ...p.own, playlistId: id.slice(2) } } : { ...p, own: null }));
});

ipcMain.handle('hybrid:search', (e, query, params) => {
  if (!fromUs(e) || typeof query !== 'string' || !query.trim()) return EMPTY_PAGE;
  return page.innertube('/search', withParams({ query: query.trim().slice(0, 200) }, params)).then(parseItems);
});

// The next page of a long list. Search continues on its own endpoint.
ipcMain.handle('hybrid:more', (e, kind, token) => {
  if (!fromUs(e) || !['browse', 'search'].includes(kind)) return EMPTY_PAGE;
  if (typeof token !== 'string' || !pure.CONTINUATION.test(token)) return EMPTY_PAGE;
  return page.innertube('/' + kind, { continuation: token }).then(parseItems);
});

ipcMain.handle('hybrid:suggest', (e, input) => {
  if (!fromUs(e) || typeof input !== 'string' || !input.trim()) return { texts: [], items: [] };
  return page.innertube('/music/get_search_suggestions', { input: input.slice(0, 200) }).then(pure.parseSuggestions);
});

ipcMain.handle('hybrid:navigate', (e, raw) => {
  const endpoint = pure.sanitizeEndpoint(raw);
  if (fromUs(e) && endpoint) return page.navigate(endpoint);
});

ipcMain.handle('hybrid:lyrics', async (e, videoId) => {
  if (!fromUs(e) || !pure.sanitizeWatch({ videoId })) return null;
  const id = pure.lyricsBrowseId(await page.innertube('/next', { videoId }));
  return id ? pure.parseLyrics(await page.innertube('/browse', { browseId: id })) : { text: '', source: '' };
});

// Timed lyrics from LRCLIB, which YouTube Music does not hand out. Only title, artist,
// album and length leave the app, and only while the setting is on.
const LRCLIB = 'https://lrclib.net/api/search?';
ipcMain.handle('hybrid:synced-lyrics', (e, q) => (fromUs(e) ? syncedLyrics(q) : null));

// Also asked by the mini player, which shows the line being sung.
async function syncedLyrics(q) {
  if (store.settings.syncedLyrics === false || !q || typeof q !== 'object') return null;
  const title = pure.lyricsTitle(q.title);
  const full = typeof q.artist === 'string' ? q.artist.slice(0, 200).trim() : '';
  const first = pure.primaryArtist(full);
  const duration = Number.isFinite(q.duration) && q.duration > 0 ? q.duration : 0;
  if (!title || !first) return null;
  try {
    let hit = await lrclib(title, full, duration);
    if (!hit && first !== full) hit = await lrclib(title, first, duration);
    // No lines is an answer too, and the windows keep it; null is a failure they ask again about.
    return { lines: hit ? pure.parseLrc(hit.syncedLyrics) : [], source: 'LRCLIB' };
  } catch {
    return null;
  }
}

async function lrclib(title, artist, duration) {
  const res = await net.fetch(LRCLIB + new URLSearchParams({ track_name: title, artist_name: artist }), {
    headers: { 'User-Agent': 'MusicUnofficial/' + app.getVersion() + ' (https://github.com/simonlinuxcraft/musicunofficial)' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error('LRCLIB ' + res.status);
  return pure.pickSynced(await res.json(), duration);
}

ipcMain.handle('hybrid:queue-add', (e, raw, position) => {
  const target = pure.sanitizeQueueTarget(raw);
  if (!fromUs(e) || !target || !page.QUEUE_POSITIONS.includes(position)) return 0;
  return page.queueAdd(target, position);
});

ipcMain.handle('hybrid:queue-remove', (e, itemId) => {
  if (fromUs(e) && Number.isInteger(itemId) && itemId >= 0) return page.queueRemove(itemId);
});

ipcMain.handle('hybrid:queue-move', (e, from, to) => {
  if (fromUs(e) && [from, to].every((n) => Number.isInteger(n) && n >= 0)) return page.queueMove(from, to);
});

// Needs a signed-in account; YouTube answers with an error otherwise.
ipcMain.handle('hybrid:playlists', (e, videoId) => {
  if (!fromUs(e) || !pure.sanitizeWatch({ videoId })) return [];
  return Promise.all([
    page.innertube('/playlist/get_add_to_playlist', { videoIds: [videoId] }).then(pure.parsePlaylistOptions),
    page.innertube('/browse', { browseId: 'FEmusic_liked_playlists' }).then(parseItems, () => null),
  ]).then(([options, library]) => pure.withCovers(options, library));
});

ipcMain.handle('hybrid:change', async (e, change) => {
  const req = fromUs(e) && pure.changeRequest(change);
  return !!req && pure.changeDone(await page.innertube(...req));
});

ipcMain.handle('hybrid:now-links', (e) => (fromUs(e) ? page.nowLinks() : []));

ipcMain.handle('hybrid:controls', (e) => (fromUs(e) ? page.readControls() : null));

ipcMain.handle('hybrid:control', (e, action, arg) => {
  if (fromUs(e) && UI_ACTIONS.includes(action)) return page.control(action, arg);
  return null;
});

ipcMain.handle('hybrid:queue', (e) => (fromUs(e) ? page.queue() : []));

ipcMain.handle('hybrid:queue-play', (e, index, videoId) => {
  if (!fromUs(e) || !Number.isInteger(index) || index < 0 || !pure.sanitizeWatch({ videoId })) return;
  return page.queuePlay(index, videoId);
});

ipcMain.handle('hybrid:settings', (e) => (fromUs(e) ? settings() : null));

ipcMain.handle('hybrid:setting', (e, key, value) => {
  if (!fromUs(e)) return null;
  // Anything else changes nothing; the page redraws from the current settings.
  if (!pure.validSetting(key, value, page.QUALITIES)) return settings();
  if (key === 'language') {
    actions.setLanguage(value);
  } else if (key === 'videoQuality') {
    store.settings.videoQuality = value;
    store.saveSettings();
    page.setQuality(value).catch(() => {});
  } else if (key === 'notify') {
    store.settings.notify = value;
    store.saveSettings();
    player.sync();
  } else if (key === 'richPresence') {
    player.setDiscord(value);
    tray.rebuild();
  } else if (key === 'syncedLyrics' || key === 'miniLyrics') {
    store.settings[key] = value;
    store.saveSettings();
    // Required here, not on top: mini-window requires this module.
    require('./mini-window').lyricsChanged();
  } else if (key === 'autostart') {
    autostart.set(value);
  } else if (key === 'closeQuits') {
    store.settings.closeQuits = value;
    store.saveSettings();
  } else if (key === 'sleep') {
    sleep.set(value);
    player.sync();
  }
  return settings();
});

ipcMain.handle('hybrid:lastfm-connect', async (e, key, secret) => {
  if (!fromUs(e)) return null;
  await lastfm.connect(key, secret);
  return settings();
});

ipcMain.handle('hybrid:lastfm-finish', async (e) => {
  if (!fromUs(e)) return null;
  await lastfm.finish();
  player.sync();
  return settings();
});

ipcMain.handle('hybrid:lastfm-disconnect', (e) => {
  if (!fromUs(e)) return null;
  lastfm.disconnect();
  player.sync();
  return settings();
});

// Fixed address; the page never hands main a URL to open.
ipcMain.on('hybrid:lastfm-account', (e) => {
  if (fromUs(e)) shell.openExternal('https://www.last.fm/api/account/create').catch((err) => console.log('[open] ' + err.message));
});

ipcMain.handle('hybrid:check-update', (e) => (fromUs(e) ? update.check() : 'error'));
ipcMain.handle('hybrid:install-update', (e) => (fromUs(e) ? update.install() : false));

ipcMain.on('hybrid:window', (e, action) => {
  if (!fromUs(e)) return;
  if (action === 'mini') actions.openMini();
  else if (action === 'minimize') win.minimize();
  else if (action === 'close') win.close();
  else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
  else if (action === 'leave-fullscreen') win.setFullScreen(false);
  else if (action === 'maximize') {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }
});

// Name and picture for the account button; null signed out or while the page cannot tell.
ipcMain.handle('hybrid:account', async (e) => {
  if (!fromUs(e) || playerAway || (await page.signedIn()) !== true) return null;
  return page.innertube('/account/account_menu', {}).then(pure.parseAccount, () => null);
});

// null while the page cannot tell, so the UI shows no sign-in button by mistake.
ipcMain.handle('hybrid:signed-in', async (e) => {
  if (!fromUs(e) || playerAway) return null;
  const v = await page.signedIn();
  return typeof v === 'boolean' ? v : null;
});

ipcMain.on('hybrid:sign-in', (e) => {
  if (fromUs(e) && playerWc && !playerWc.isDestroyed()) playerWc.loadURL(SIGN_IN).catch(() => {});
});

// Where the page measured a slot for the player view, in CSS pixels of its own zoom.
ipcMain.on('hybrid:player-view', (e, kind, r, covered) => {
  if (!fromUs(e)) return;
  const ok = ['stage', 'page'].includes(kind) && r && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(r[k]));
  if (!ok) {
    mainWindow.cover(false);
    return mainWindow.place(null, null);
  }
  const z = win.webContents.getZoomFactor();
  const px = (v) => Math.max(0, Math.round(v * z));
  mainWindow.place(kind, { x: px(r.x), y: px(r.y), width: px(r.width), height: px(r.height) });
  // A menu or dialog of the UI lies where the view is; a native view would draw over it.
  mainWindow.cover(covered === true);
});

// The player stores the quality only while a track is loaded, so each new track gets it again.
let qualityFor = null;
function onTrack(t) {
  if (!t || t.ad || !t.videoId || t.videoId === qualityFor) return;
  qualityFor = t.videoId;
  page.setQuality(store.settings.videoQuality || 'auto').catch(() => {
    qualityFor = null;
  });
}

module.exports = {
  create,
  onTrack,
  show,
  hide,
  destroy,
  saveBounds,
  reload: () => alive() && win.webContents.reload(),
  isShown: () => alive() && win.isVisible() && !win.isMinimized(),
  isFocused: () => alive() && win.isFocused(),
  webContents: () => (alive() ? win.webContents : null),
  syncedLyrics,
  updateEvent: (event, data) => {
    if (!alive()) return false;
    win.webContents.send('hybrid:update', event, data);
    return true;
  },
};
