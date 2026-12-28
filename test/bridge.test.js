'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'inject', 'bridge.js'), 'utf8').replaceAll('__SELECTORS__', '{}');

function page(states) {
  let sent = 0;
  const app = { dispatchEvent: () => sent++ };
  const queue = () => states[Math.min(sent, states.length) - 1];
  const window = {};
  const bridge = vm.runInNewContext(SOURCE, {
    window,
    document: { querySelector: () => ({ queue: { store: { getState: () => ({ queue: queue() }) } } }) },
    CustomEvent: class {},
    setTimeout: (fn) => setImmediate(fn),
  });
  return { app, bridge, window, sent: () => sent };
}

const settle = () => new Promise((r) => setTimeout(r, 50));
const LOST = { isGenerating: false, items: [], automixItems: [1] };
const PLAYING = { isGenerating: false, items: [1], automixItems: [] };

test('a navigation the page dropped is sent again', async () => {
  const p = page([LOST, PLAYING]);
  p.bridge.navigate(p.app, {});
  await settle();
  assert.equal(p.sent(), 2);
});

test('a navigation that works is sent once, a lost one at most three times', async () => {
  const ok = page([PLAYING]);
  ok.bridge.navigate(ok.app, {});
  const lost = page([LOST]);
  lost.bridge.navigate(lost.app, {});
  await settle();
  assert.deepEqual([ok.sent(), lost.sent()], [1, 3]);
});

test('a newer navigation ends the retries of the one before', async () => {
  const p = page([LOST]);
  p.bridge.navigate(p.app, {});
  p.window.__ytmNav = {};
  await settle();
  assert.equal(p.sent(), 1);
});

test('adding to a queue that is not fully loaded asks again without its context', async () => {
  const asked = [];
  const added = [];
  const state = { queueContextParams: 'ctx', nextQueueItemId: 1, selectedItemIndex: 0, items: [1] };
  const bridge = vm.runInNewContext(SOURCE, {
    window: {},
    document: {
      querySelector: () => ({ queue: { store: { getState: () => ({ queue: state }) } }, dispatch: (a) => added.push(...a.payload.items) }),
      querySelectorAll: () => [],
    },
  });
  const fetch = async (url, body) => {
    asked.push(body.queueContextParams);
    return body.queueContextParams ? {} : { queueDatas: [{ content: 'a' }, { content: 'b' }] };
  };
  const n = await bridge.queueAdd({ networkManager: { fetch } }, { playlistId: 'PLx' }, 'INSERT_AT_END');
  assert.deepEqual([n, asked, added], [2, ['ctx', undefined], ['a', 'b']]);
});

function avPage(loads = true) {
  const s = { mode: 'ATV_PREFERRED', id: 'song', state: 1, presses: [], early: 0 };
  const press = (mode, id) => () => {
    if (s.state === 3) s.early++;
    s.presses.push(id);
    s.mode = mode;
    if (!loads) return;
    s.state = 3;
    setTimeout(() => Object.assign(s, { id, state: 1 }), 10);
  };
  const els = {
    'ytmusic-av-toggle': { getAttribute: () => s.mode },
    'ytmusic-av-toggle .song-button': { click: press('ATV_PREFERRED', 'song') },
    'ytmusic-av-toggle .video-button': { click: press('OMV_PREFERRED', 'video') },
    '#movie_player': { getVideoData: () => ({ video_id: s.id }), getPlayerState: () => s.state },
  };
  const window = {};
  const context = { window, document: { querySelector: (sel) => els[sel] }, setTimeout: (fn) => setTimeout(fn, 1) };
  // A new bridge per call, as src/page.js does it.
  return { s, window, control: (action) => vm.runInNewContext(SOURCE, context).control(null, action, true) };
}

test('song/video clicks during a switch wait for it, the last one wins', async () => {
  const p = avPage();
  await Promise.all([p.control('avVideo'), p.control('avSong')]);
  assert.deepEqual([p.s.id, p.s.presses, p.s.early], ['song', ['video', 'song'], 0]);
  await Promise.all([p.control('avVideo'), p.control('avSong'), p.control('avVideo')]);
  assert.deepEqual([p.s.id, p.s.presses.length], ['video', 3]);
});

test('a song/video switch that never loads does not block the next one', async () => {
  const p = avPage(false);
  await p.control('avVideo');
  assert.equal(p.window.__ytmAv, null);
});

test('the quality is only set when the player remembers another one', async () => {
  const set = async (stored, q, expiration = Date.now() + 1000) => {
    const calls = [];
    const player = { getPlayerState: () => 1, setPlaybackQualityRange: (a) => calls.push(a) };
    const entry = stored === null ? null : JSON.stringify({ data: JSON.stringify({ quality: stored }), expiration });
    const bridge = vm.runInNewContext(SOURCE, { window: {}, document: { querySelector: () => player }, localStorage: { getItem: () => entry }, setTimeout });
    await bridge.setQuality({}, q);
    return calls.length;
  };
  assert.equal(await set(1440, 'hd1440'), 0);
  assert.equal(await set(0, 'auto'), 0);
  assert.equal(await set(null, 'auto'), 0);
  assert.equal(await set(null, 'hd1440'), 1);
  assert.equal(await set(1440, 'auto'), 1);
  assert.equal(await set(1440, 'hd1440', 1), 1);
});
