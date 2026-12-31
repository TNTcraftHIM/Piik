import { afterEach, expect, test, vi } from 'vitest';
import { WatchPlayer } from '../src/client/channel/watch-playback';
import { AppPageMedia, type WatchMediaEvent, type WatchMediaState } from '../src/client/channel/watch-media';
import { ChannelSession } from '../src/client/channel/session';
import type { RoomStages } from '../src/client/channel/room-stages';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

test('a manual original-page seek arriving during a waiting read keeps the local position', async () => {
  vi.useFakeTimers(); let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 90, readyState: 4, ended: false, buffered: [[0, 90]] };
  let event!: (event: WatchMediaEvent) => void;
  const read = vi.fn(async () => ({ ...state }));
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const media = new AppPageMedia({ selectedCandidateId: 'generated-video', read, patch,
    listen: listener => { event = listener; return () => {}; }, focus: async () => {}, close() {},
  });
  const player = new WatchPlayer('generated-room', false, media, () => {});
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: 'media', position: 10, paused: false, rate: 1, anchorTime: 0 });
    await player.ready();
    now = 1000; state.position = 40;
    let finish!: () => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...state }); }));
    event('waiting');
    await vi.advanceTimersByTimeAsync(0);
    event('seeked'); event('playing');
    // The sharer also refreshes the same advancing clock while the local read is pending.
    player.update({ timeline: 'media', position: 11, paused: false, rate: 1, anchorTime: now });
    now += 450; state.position = 40.45; finish();
    await player.serialize(async () => {});
    expect(patch).not.toHaveBeenCalled();
    expect(player.blockedReason).toBe('local-seek');
    now += 1000; state.position = 41.45;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    await player.resume();
    expect(patch).toHaveBeenCalledWith({ position: 12.45 }, 'generated-video', true);
    expect(player.blockedReason).toBeNull();
    // A real host seek keeps priority even if the local original-page seek also reports completion.
    now = 3000; state.position = 40; patch.mockClear();
    read.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...state }); }));
    event('waiting'); await vi.advanceTimersByTimeAsync(0);
    event('seeked');
    player.update({ timeline: 'media', position: 60, paused: true, rate: 1, anchorTime: now });
    now += 450; finish();
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledWith({ position: 60, paused: true }, 'generated-video', true);
    expect(player.blockedReason).toBeNull();
  } finally { player.close(); }
});

function originalPageSession(state: WatchMediaState) {
  vi.stubGlobal('window', { localStorage: { getItem: () => null } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('location', { origin: 'https://owned.test', hash: '' });
  vi.stubGlobal('history', { state: null });
  let event!: (event: WatchMediaEvent) => void;
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const media = new AppPageMedia({ selectedCandidateId: 'generated-video', read: async () => ({ ...state }), patch,
    listen: listener => { event = listener; return () => {}; }, focus: async () => {}, close() {},
  });
  const player = new WatchPlayer('room', false, media, () => {});
  player.mode = 'direct';
  const session = new ChannelSession();
  const request = vi.fn(async (_command: object) => ({ type: 'watch_ready', serverTime: performance.now() }));
  Object.assign(session, { view: { ...session.getSnapshot(), connection: 'connected' } });
  Object.assign(Reflect.get(session, 'connection'), { socket: { readyState: WebSocket.OPEN, send: vi.fn(), close: vi.fn() } });
  Object.assign(Reflect.get(session, 'requests'), { request });
  const stage = (session as unknown as { stages: RoomStages }).stages.stage('room');
  stage.useWatch('activity', player);
  return { session, player, patch, request, event: (value: WatchMediaEvent) => event(value) };
}

test('foreground refresh keeps original-page drift and buffering under the ordinary sync rule', async () => {
  vi.useFakeTimers(); let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 120, readyState: 4, buffered: [[0, 120]], ended: false };
  const { session, player, patch, request, event } = originalPageSession(state);
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: 'media', position: 10, rate: 1, paused: false, anchorTime: 0 });
    await player.ready();
    now = 1000; state.position = 10.4;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    await session.resumeWatches('refresh');
    await player.serialize(async () => {});
    expect(patch).not.toHaveBeenCalled();
    state.readyState = 2; state.buffered = [[0, 10.8]]; event('waiting');
    now = 3000;
    await session.resumeWatches('refresh');
    expect(request).toHaveBeenCalledTimes(2);
    await player.serialize(async () => {});
    expect(patch).not.toHaveBeenCalled();
    state.readyState = 4; event('playing');
    await player.serialize(async () => {});
    expect(patch).not.toHaveBeenCalled();
    state.buffered = [[0, 120]]; now = 4000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 14 }, 'generated-video', true);
    state.buffered = [[0, 15]];
    player.update({ timeline: 'media', position: 70, rate: 1, paused: true, anchorTime: now });
    await player.serialize(async () => {});
    expect(patch).toHaveBeenLastCalledWith({ position: 70, paused: true }, 'generated-video', true);
  } finally { session.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

test('actual rejoin and a changed clock still align an original-page player with unknown buffering', async () => {
  vi.useFakeTimers(); let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 120, readyState: 4, buffered: null, ended: false };
  const { session, player, patch, request } = originalPageSession(state);
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: 'media', position: 10, rate: 1, paused: false, anchorTime: 0 });
    await player.ready();
    now = 10000;
    await session.resumeWatches('refresh');
    await player.serialize(async () => {});
    expect(patch).not.toHaveBeenCalled();
    await session.resumeWatches();
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 20 }, 'generated-video', true);
    // A clock jump, unlike an ordinary foreground refresh, invalidates the old alignment.
    now = 11000;
    request.mockResolvedValueOnce({ type: 'watch_ready', serverTime: now + 10000 });
    await session.resumeWatches('refresh');
    await player.serialize(async () => {});
    expect(patch).toHaveBeenLastCalledWith({ position: 31 }, 'generated-video', true);
  } finally { session.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

test('an original-page viewer can scrub locally and choose Sync, as the accepted watch contract requires', async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: true, rate: 1, duration: 90, readyState: 4, ended: false, buffered: [[0, 90]] };
  let event!: (event: WatchMediaEvent) => void;
  const patches: object[] = [];
  const media = new AppPageMedia({
    selectedCandidateId: 'generated-video',
    read: async () => ({ ...state }),
    patch: async value => { patches.push(value); Object.assign(state, value); },
    listen: listener => { event = listener; return () => {}; },
    focus: async () => {}, close() {},
  });
  const viewer = new WatchPlayer('generated-room', false, media, () => {});
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: 'media', position: 10, paused: true, rate: 1, anchorTime: 0 });
    await viewer.ready();
    state.position = 40;
    event('seeked');
    now = 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.position).toBe(40);
    expect(viewer.blockedReason).toBe('local-seek');
    await viewer.resume();
    expect(state.position).toBe(10);
    expect(viewer.blockedReason).toBeNull();
  } finally { viewer.close(); }
});

test('an original-page shared seek does not become a local scrub when decode finishes later', async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 90, readyState: 4, ended: false, buffered: [[0, 90]] };
  let event!: (event: WatchMediaEvent) => void;
  const patches: object[] = [];
  const media = new AppPageMedia({ selectedCandidateId: 'generated-video',
    read: async () => ({ ...state }),
    patch: async value => {
      patches.push(value); Object.assign(state, value);
      if ("position" in value && value.position !== undefined) { state.readyState = 1; event('waiting'); }
    },
    listen: listener => { event = listener; return () => {}; }, focus: async () => {}, close() {},
  });
  const viewer = new WatchPlayer('generated-room', false, media, () => {});
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: 'media', position: 10, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    viewer.update({ timeline: 'media', position: 40, paused: false, rate: 1, anchorTime: 0 });
    await viewer.serialize(async () => {});
    now = 2500;
    await vi.advanceTimersByTimeAsync(2500);
    state.readyState = 4;
    event('seeked');
    event('playing');
    await viewer.serialize(async () => {});
    expect(viewer.blockedReason).toBeNull();
    expect(patches).toContainEqual({ position: 42.5 });
  } finally { viewer.close(); }
});

test('an unbuffered manual seek on the original page remains local after its first frame arrives', async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 90, readyState: 4, ended: false, buffered: [[0, 15]] };
  let event!: (event: WatchMediaEvent) => void;
  const patches: object[] = [];
  const media = new AppPageMedia({ selectedCandidateId: 'generated-video',
    read: async () => ({ ...state }), patch: async value => { patches.push(value); Object.assign(state, value); },
    listen: listener => { event = listener; return () => {}; }, focus: async () => {}, close() {},
  });
  const viewer = new WatchPlayer('generated-room', false, media, () => {});
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: 'media', position: 10, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    state.position = 40; state.readyState = 1;
    event('waiting');
    await viewer.serialize(async () => {});
    now = 2500;
    await vi.advanceTimersByTimeAsync(2500);
    state.readyState = 4; state.buffered = [[0, 15], [40, 50]];
    event('seeked'); event('playing');
    await viewer.serialize(async () => {});
    expect(state.position).toBe(40);
    expect(viewer.blockedReason).toBe('local-seek');
  } finally { viewer.close(); }
});

test('an original-page seek reply delayed behind IPC still recognizes its own advancing seek', async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 90, readyState: 4, ended: false, buffered: [[0, 90]] };
  let event!: (event: WatchMediaEvent) => void;
  const patches: object[] = [];
  const media = new AppPageMedia({ selectedCandidateId: 'generated-video',
    read: async () => ({ ...state }), patch: async value => { patches.push(value); Object.assign(state, value); },
    listen: listener => { event = listener; return () => {}; }, focus: async () => {}, close() {},
  });
  const viewer = new WatchPlayer('generated-room', false, media, () => {});
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: 'media', position: 10, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    viewer.update({ timeline: 'media', position: 40, paused: false, rate: 1, anchorTime: 0 });
    await viewer.serialize(async () => {});
    // The native media advances 0.5 s, but the event/read round trip takes 2 s.
    now = 2000; state.position = 40.5;
    event('seeked');
    await viewer.serialize(async () => {});
    expect(viewer.blockedReason).toBeNull();
  } finally { viewer.close(); }
});
