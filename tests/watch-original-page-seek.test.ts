import { afterEach, expect, test, vi } from 'vitest';
import { WatchPlayer } from '../src/client/channel/watch-playback';
import { AppPageMedia, type WatchMediaEvent, type WatchMediaState } from '../src/client/channel/watch-media';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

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
