// Local prototype acceptance: agent-browser drives real UI/session and WebRTC.
// Media scenarios substitute only OS capture with moving canvas and oscillator tracks.
import assert from "node:assert/strict";
import { browserCheckOptions } from "./browser-check-options.mjs";
import { fixture } from "./browser-fixture.mjs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appRoom, nativeRoom } from "./browser-native-acceptance.mjs";
// On Windows the daemon can inherit a CLI pipe. Wait for the command's exit,
// rather than execFile's close event, which would also wait for that daemon.
function run(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", bytes => { stdout += bytes; });
    child.stderr.on("data", bytes => { stderr += bytes; });
    const timer = setTimeout(() => { child.kill(); reject(new Error("agent-browser command timed out")); }, 35_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", code => {
      clearTimeout(timer);
      child.stdout.destroy(); child.stderr.destroy();
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || stdout || `agent-browser exited ${code}`));
    });
  });
}
const executable = process.env.AGENT_BROWSER_BIN ?? (process.platform === "win32"
  ? join(process.env.APPDATA, "npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe")
  : "agent-browser");
const origin = process.env.CHANNEL_UI_ORIGIN ?? "http://127.0.0.1:8790";
assert(["127.0.0.1", "localhost"].includes(new URL(origin).hostname), "Acceptance only targets loopback");
const output = resolve(process.env.CHANNEL_ACCEPTANCE_OUTPUT ?? "build/channel-acceptance");
const ownerKey = process.env.PIIK_OWNER_KEY;
const { scenario, active, manualRelay } = browserCheckOptions(process.argv.slice(2));
const backupOnly = scenario === "backup", roomsOnly = scenario === "rooms", previews = scenario === "previews";
assert(backupOnly || ownerKey, "Set the local server's owner bootstrap key for owner scenarios");
const sessionPrefix = `channel-acceptance-${randomUUID()}`;
const sessions = ["a", "b", "c", "d", "e"].map(name => `${sessionPrefix}-${name}`);
async function browser(index, ...args) {
  if (["click", "dblclick", "hover"].includes(args[0])) await browser(index, "scrollintoview", args[1]);
  // Omitting launch options on later commands selects a different Browser context.
  const { stdout } = await run(executable, ["--session", sessions[index], "--json",
    ...(backupOnly ? ["--download-path", output] : [...(roomsOnly ? ["--download-path", join(temporary, "downloads")] : []), "--args", "--no-sandbox,--autoplay-policy=no-user-gesture-required",
      "--init-script", join(temporary, `${index}.js`)]), ...args]);
  const result = JSON.parse(stdout);
  assert(result.success, result.error ?? `agent-browser ${args[0]} failed`);
  return result.data;
}
const { evaluate, until, captureProbe, hook, action, view, picture, playing, progressing, capturedScreen, sample,
  voicePublication, audioProgressing, audioReceiving, assertNoError } = fixture(browser);
const voicePlayback = (index, publications, retain = false) => evaluate(index,
  `${JSON.stringify(publications)}.map(id => window.__channelProbe.voicePlayback(id, ${retain}))`);
const voiceTrack = (index, publication) => evaluate(index,
  `window.__channelProbe.objectId(${hook}.snapshot().streams.get(${JSON.stringify(publication)}).getAudioTracks()[0])`);
const nativeVoicePlaying = values => values.length > 0 && values.every(value =>
  value.current.some(player => player.connected && player.bound && !player.paused && !player.muted && player.volume === 1 && player.time > 0));
// Deafen silences the actual players without letting a browser queue old speech.
// Leaving voice must release them.
async function checkVoicePlayers(index, publications, muted) {
  const read = () => voicePlayback(index, publications);
  const playing = values => values.length > 0 && values.every(({ current, retained }) =>
    retained.length > 0 && retained.every(p => current.some(player => player.element === p.element)
      && p.connected && p.bound && !p.paused && p.muted === muted && p.volume === 1)
    && (!muted || current.every(p => p.muted)));
  const first = await until("voice players keep their bindings and follow local deafen", read, playing);
  await until("the same players keep consuming live voice", read, values => playing(values)
    && values.every(({ retained }, i) => retained.every((p, j) => p.time > first[i].retained[j].time)));
}
const voicePlayersRetired = values => values.length > 0 && values.every(value =>
  value.retained.length > 0 && value.retained.every(player => player.paused && !player.bound && !player.connected)
  && value.current.every(player => player.paused || player.muted || player.volume === 0));
const dropSignaling = index => evaluate(index,
  "window.__channelProbe.sockets.filter(socket => socket.readyState === WebSocket.OPEN && new URL(socket.url).pathname === '/channel').forEach(socket => socket.close())");
// The room scrolls within its panels. Chromium full-page capture can resize
// the viewport to 1×1 and switch the room into its phone layout mid-shot.
async function captureRoom(index, file) {
  const bounds = await evaluate(index, `(() => {
    const { scrollWidth, scrollHeight } = document.documentElement;
    return { scrollWidth, scrollHeight, innerWidth, innerHeight };
  })()`);
  assert(bounds.scrollWidth <= bounds.innerWidth && bounds.scrollHeight <= bounds.innerHeight,
    `${file} exceeds the room viewport: ${JSON.stringify(bounds)}`);
  await browser(index, "screenshot", join(output, file));
}
async function waitForDrawer(index, selector) {
  await evaluate(index, `(async () => {
    const panel = document.querySelector(${JSON.stringify(selector)});
    await Promise.allSettled(panel.getAnimations().map(animation => animation.finished));
    return true;
  })()`);
}
async function showRoomList(index) {
  if (await evaluate(index, `!!document.querySelector('#c3-rooms-trigger[aria-expanded="false"]')`)) {
    await browser(index, "click", "#c3-rooms-trigger");
    await browser(index, "wait", "#c3-room-list:not([hidden], [inert])");
    await waitForDrawer(index, "#c3-room-list");
  }
}
async function openListedRoom(index, name) {
  await showRoomList(index);
  const room = `#c3-room-list .c3-room-link[aria-label=${JSON.stringify(name)}]`;
  await browser(index, "click", room);
  await until("the requested room is selected", () => evaluate(index,
    `document.querySelector(${JSON.stringify(room)})?.getAttribute("aria-current")`), current => current === "page");
}
async function newRoomForm(index, name) {
  await showRoomList(index);
  await browser(index, "find", "role", "button", "click", "--name", "Create room", "--exact");
  await browser(index, "fill", ".c3-room-form .c3-identity-name input", name);
}
function submitSettings(index) {
  return browser(index, "click", "dialog.c3-settings-dialog:is([open], :popover-open) .c3-settings-footer button[type=submit]");
}
async function roomSettings(index, roomId) {
  await showRoomList(index);
  const room = (await view(index)).state.channel.rooms.find(room => room.id === roomId);
  const row = `#c3-room-list .c3-room-item:has(.c3-room-link[aria-label=${JSON.stringify(room.name)}])`;
  await browser(index, "hover", `${row} .c3-room-link`);
  await browser(index, "click", `${row} .c3-room-manage button`);
  await browser(index, "wait", 'dialog.c3-settings-dialog:is([open], :popover-open) form[id$="-room-form"]');
}
async function roomInvitation(index, roomId) {
  const room = (await view(index)).state.channel.rooms.find(room => room.id === roomId);
  assert(room, "the invitation belongs to a visible room");
  await showRoomList(index);
  await browser(index, "click", `.c3-room-link[aria-label=${JSON.stringify(room.name)}]`);
  await browser(index, "find", "role", "button", "click", "--name", `Invite to ${room.name}`, "--exact");
  await browser(index, "wait", ".c3-room-invitation:popover-open");
}

async function playbackSettings(index, publication, remote) {
  const trigger = `article[data-source-id=${JSON.stringify(publication)}] button[aria-label="${remote ? "Playback settings" : "Local preview"}"][aria-controls]`;
  const preferences = '.lr-playback-settings:popover-open button[aria-label="Playback & connection settings"]';
  const inspect = () => evaluate(index, `(() => {
    const trigger = document.querySelector(${JSON.stringify(trigger)});
    const panel = document.getElementById(trigger.getAttribute('aria-controls'));
    return {
      mounted: !!panel.querySelector('.lr-viewer-settings'),
      open: panel.matches(':popover-open'),
      panelFocused: document.activeElement === panel,
      controlFocused: panel.contains(document.activeElement) && document.activeElement.matches('button'),
      triggerFocused: document.activeElement === trigger,
      preferences: !!panel.querySelector('[aria-label="Playback & connection settings"]'),
      retry: !!panel.querySelector('[aria-label="Reconnect video"]'),
      preview: !!panel.querySelector('[aria-label="Local preview"]'),
    };
  })()`);
  assert.equal((await inspect()).mounted, false, "closed settings stay unmounted");
  await browser(index, "focus", trigger);
  await browser(index, "press", "Enter");
  const opened = await until("settings mount with focus on the panel", inspect, value => value.mounted && value.open && value.panelFocused);
  assert.equal(opened.preferences, remote);
  assert.equal(opened.preview, !remote);
  assert.equal(opened.retry, remote);
  await browser(index, "press", "Tab");
  assert.equal((await inspect()).controlFocused, true, "Tab enters the settings controls");
  await browser(index, "press", "Escape");
  if ((await inspect()).open) await browser(index, "press", "Escape");
  await until("settings close, unmount and restore the trigger focus", inspect,
    value => !value.open && !value.mounted && value.triggerFocused);
  if (remote) {
    await browser(index, "press", "Enter");
    await browser(index, "wait", preferences);
    await browser(index, "click", preferences);
    const dialog = "dialog.c3-personal-settings:is([open], :popover-open)";
    await browser(index, "wait", `${dialog} [data-page]:not([hidden]) [role="switch"][aria-label="Increase playback buffering"]`);
    assert.equal((await inspect()).open, false);
    await browser(index, "click", `${dialog} .c3-settings-close button[aria-label="Close"]`);
    await until("playback preferences close", () => evaluate(index, `!!document.querySelector('${dialog}')`), open => !open);
  }
}

// The catalogue supplies nine screens including the requested share. A
// pending control request and muted sound both add tools to the local tile.
async function gridStopTargets(index) {
  await browser(index, "set", "viewport", "1460", "850");
  await browser(index, "open", `${origin}/__tooltip-preview?channel-room&layout=full&screens=8&remote-request=1`);
  const owner = ".c3-monitor-grid.is-grid .c3-monitor-publishing:has(.lr-remote-trigger)";
  await browser(index, "wait", owner + " .lr-remote-trigger");
  const settings = owner + ' button[aria-label^="Settings for "]';
  await browser(index, "click", settings);
  const card = ".c3-quality-picker:popover-open";
  const sound = card + ' button[aria-label="Shared sound"]';
  await browser(index, "click", sound + '[aria-pressed=true]');
  await browser(index, "wait", sound + '[aria-pressed=false]');
  const close = card + ' > header button[aria-label="Close"]';
  await browser(index, "click", close);

  const results = [];
  for (const [width, companion] of [[1088, true], [754, false]]) {
    if (!companion) await browser(index, "set", "viewport", "1460", "850");
    for (const trigger of ["#c3-rooms-trigger", "#c3-companion-trigger"]) {
      if (await evaluate(index, `!!document.querySelector('${trigger}[aria-expanded=${!companion}]')`))
        await browser(index, "click", trigger);
    }
    await browser(index, "set", "viewport", String(width), "980");
    await browser(index, "mouse", "move", "1", "1");
    const result = await evaluate(index, `(async () => {
      await document.fonts.ready;
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
      await frame(); await frame();
      const visible = el => !!el?.offsetWidth && el.offsetHeight > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      const grid = document.querySelector('.c3-room-preview .c3-monitor-grid.is-grid');
      const tiles = [...grid.querySelectorAll(':scope > .c3-monitor-tile')].filter(visible);
      const box = el => el.getBoundingClientRect();
      const beside = (selector, left) => {
        const el = document.querySelector(selector);
        if (!visible(el) || el.closest('[inert]')) return false;
        const r = box(el);
        return r.left >= 0 && r.right <= innerWidth && (left ? r.right <= box(grid).left : r.left >= box(grid).right);
      };
      const adjacent = (tile, peer) => {
        const a = box(tile), b = box(peer);
        return (a.right <= b.left || b.right <= a.left) && a.top < b.bottom && b.top < a.bottom;
      };
      const checks = tiles.map(tile => {
        const bounds = box(tile);
        const stops = [...tile.querySelectorAll('.c3-monitor-close button')].filter(visible);
        return stops.length > 0 && stops.every(button => {
          const r = box(button);
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !button.matches(':disabled, [aria-disabled=true]') && button.contains(hit)
            && r.left >= bounds.left && r.right <= bounds.right && r.top >= bounds.top && r.bottom <= bounds.bottom
            && tiles.every(other => other === tile || box(other).left >= r.right || box(other).right <= r.left
              || box(other).top >= r.bottom || box(other).bottom <= r.top);
        });
      });
      const right = document.querySelector('#c3-companion');
      return { width: innerWidth, height: innerHeight, left: beside('#c3-room-list', true),
        right: !visible(right) ? false : beside('#c3-companion', false) ? true : null,
        own: tiles.some(t => visible(t.querySelector('.c3-monitor-publishing .c3-monitor-close button'))
          && tiles.some(peer => adjacent(t, peer))), checks };
    })()`);
    results.push({ width, companion, result });
    // A compact tile may leave the source action in its settings.
    await browser(index, "click", settings);
    await browser(index, "wait", sound + '[aria-pressed=false]');
    const source = owner + ' button[aria-label^="Switch source for "]';
    assert.equal(await evaluate(index, `[...document.querySelectorAll(${JSON.stringify(source)})]
      .filter(b => b.offsetWidth && b.checkVisibility() && !b.matches(':disabled, [aria-disabled=true]')).length`), 1);
    await browser(index, "click", close);
  }
  for (const { width, companion, result } of results) {
    assert(result.width === width && result.height === 980 && result.left && result.right === companion
      && result.own && result.checks.length === 9, `Nine screens beside the expected sidebars: ${JSON.stringify(result)}`);
  }
  assert(results.every(({ result }) => result.checks.every(Boolean)),
    `Stop controls must be reachable within their tiles: ${JSON.stringify(results)}`);
  return results.map(({ result }) => result);
}

// On a small desktop the list floats over the picture. The focused picture
// can be smaller still when another source fits in a strip beside it.
async function narrowPlayback(index, roomId, remote) {
  await browser(index, "click", ".c3-site-name-action");
  await browser(index, "click", '.c3-channel-menu:popover-open [role="menuitemradio"][aria-label="Minimal"]');
  await browser(index, "set", "viewport", "920", "640");
  await browser(index, "wait", ".c3-shell[data-minimal][data-room-list-drawer]");
  if (await evaluate(index, "!!document.querySelector('#c3-companion-trigger[aria-expanded=false]')"))
    await browser(index, "click", "#c3-companion-trigger");
  await showRoomList(index);
  await until("the list accepts focus as it opens", () => evaluate(index, `({
    focus: document.activeElement.id,
    drawer: !!document.querySelector('.c3-shell[data-minimal][data-sidebars="rail"][data-room-list-drawer][data-room-list-open] .c3-room-list-scrim'),
    open: !!document.querySelector('#c3-rooms-trigger[aria-expanded=true]'),
    roomInert: !!document.querySelector('.c3-main[inert]')
  })`), state => state.focus === "c3-room-list-heading" && state.drawer && state.open && state.roomInert);
  await browser(index, "press", "Escape");
  await until("the list gives focus back", () => evaluate(index, "document.activeElement.id"),
    id => id === "c3-rooms-trigger");
  assert.equal(await evaluate(index, "!!document.querySelector('.c3-shell[data-room-list-peek], .c3-room-list-scrim, .c3-main[inert], #c3-rooms-trigger[aria-expanded=true]')"), false);
  const local = await capturedScreen(index, roomId);
  const tile = `article[data-source-id="${local}"]`;
  await browser(index, "wait", tile);
  if (await evaluate(index, `!document.querySelector('${tile}.is-focused')`)) {
    await browser(index, "hover", tile);
    await browser(index, "click", `${tile} button[aria-label^="Focus"]`);
  }
  const checkControls = withConnection => until("the focused share's controls have separate targets beside a preview", () => evaluate(index, `(() => {
    const card = document.querySelector('${tile}.is-focused');
    const grid = card?.closest('[data-side-strip]');
    const preview = grid?.querySelector('article[data-source-id="${remote}"].is-thumbnail');
    if (!preview?.offsetWidth || grid.clientWidth <= 480 || card.offsetWidth > 480
      || !card.hasAttribute('data-compact-caption') || card.getBoundingClientRect().right > preview.getBoundingClientRect().left) return false;
    const share = [...card.querySelectorAll('footer .c3-share-actions > .c3-share-control button[aria-haspopup="dialog"]')]
      .filter(button => button.checkVisibility());
    if (!share.some(button => button.popoverTargetElement?.matches('.c3-share-picker'))
      || !share.at(-1)?.popoverTargetElement?.matches('.c3-quality-picker')) return false;
    const connection = card.querySelector('footer .c3-source-connection button');
    if (!connection || connection.checkVisibility() !== ${withConnection}) return false;
    const controls = [...(${withConnection} ? [connection] : []), ...share,
      card.querySelector('footer .c3-monitor-pause button'), card.querySelector('footer .c3-monitor-close button')];
    let right = card.getBoundingClientRect().left;
    return controls.every(button => {
      if (!button || button.disabled) return false;
      const box = button.getBoundingClientRect();
      if (box.left < right || box.right > card.getBoundingClientRect().right) return false;
      right = box.right;
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
  })()`), Boolean);
  await checkControls(false);
  await browser(index, "set", "viewport", "1230", "640");
  await checkControls(true);
  await browser(index, "click", `${tile} footer .c3-source-connection button`);
  await browser(index, "wait", "#c3-connections-panel:popover-open .c3-connections-content");
  await browser(index, "click", '#c3-connections-panel > header button[aria-label="Close"]');
  await browser(index, "click", `${tile} .c3-monitor-close button`);
  await until("the local share stops without stopping the viewer", () => view(index),
    value => !value.state.publications.some(source => source.id === local) && value.state.subscriptions.includes(remote));
  await progressing(index, remote);
}

async function senderAllocationFailure() {
  const result = await evaluate(0, `(async () => {
    const { ChannelTransport } = await import('/src/client/channel/transport.ts');
    const deadline = Date.now() + 25000;
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const wait = async (label, sample) => {
      while (Date.now() < deadline) { if (await sample()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
      throw new Error(label);
    };
    const context = new AudioContext(), oscillator = context.createOscillator();
    const destination = context.createMediaStreamDestination(); oscillator.connect(destination); oscillator.start(); await context.resume();
    const audio = destination.stream.getAudioTracks()[0];
    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
    const paint = canvas.getContext('2d'); let frame = 0;
    const timer = setInterval(() => { paint.fillStyle = 'hsl(' + (++frame * 13 % 360) + ' 80% 50%)'; paint.fillRect(0, 0, 160, 90); }, 50);
    const video = canvas.captureStream(20).getVideoTracks()[0], secondVideo = video.clone(), candidateVideo = video.clone();
    const failures = [], received = [], consumers = [], inputs = new Map();
    const { exportBrowserDebug } = await import('/src/client/lib/debug.ts');
    let left, right;
    const options = (polite, send) => ({ polite, iceServers: [], send, connected() {}, roomData() {},
      failed() { failures.push('pair'); }, outgoingFailed(id) { failures.push(id); },
      receive(id, stream) {
        inputs.set(id, stream);
        const element = document.createElement(stream.getVideoTracks().length ? 'video' : 'audio');
        element.muted = true; element.autoplay = true; element.srcObject = stream;
        element.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0'; document.body.append(element);
        consumers.push(element); void element.play().catch(() => {});
      }, data(kind, data) { received.push(data); },
    });
    const stats = async () => {
      const values = [];
      for (const [side, pc] of [['sender', left.pc], ['receiver', right.pc]]) {
        for (const report of (await pc.getStats()).values()) {
          if (report.type === (side === 'sender' ? 'outbound-rtp' : 'inbound-rtp') && (report.kind ?? report.mediaType) === 'audio') {
            values.push({ side, id: report.id, packets: report.packetsSent ?? report.packetsReceived ?? 0 });
          }
        }
      }
      return values;
    };
    const advancing = (before, after) => ['sender', 'receiver'].every(side => before.some(old => old.side === side &&
      after.some(next => next.side === side && next.id === old.id && next.packets > old.packets)));
    const videoSample = async id => {
      const track = inputs.get(id)?.getVideoTracks()[0];
      const receiver = right.pc.getReceivers().find(receiver => receiver.track === track);
      if (!receiver) return null;
      const report = [...(await receiver.getStats()).values()].find(report => report.type === 'inbound-rtp' && report.kind === 'video');
      return report ? { id: report.id, frames: report.framesDecoded ?? 0 } : null;
    };
    const senderSnapshot = () => new Map(left.pc.getSenders().filter(sender => sender.track)
      .map(sender => [sender, sender.track]));
    const retainsOnly = expected => {
      const actual = senderSnapshot();
      return actual.size === expected.size && [...expected].every(([sender, track]) =>
        actual.get(sender) === track && track.readyState === 'live');
    };
    const voice = { kind: 'voice', stream: new MediaStream([audio]) };
    try {
      left = new ChannelTransport(options(false, signal => right.signal(signal)));
      right = new ChannelTransport(options(true, signal => left.signal(signal)));
      left.setRooms(['allocation-check']); right.setRooms(['allocation-check']);
      left.setOutgoing(new Map([['voice', voice]]));
      await wait('voice and base channels did not establish', async () => inputs.has('voice') && left.isRoomDataReady() && right.isRoomDataReady() && (await stats()).every(value => value.packets > 0) && (await stats()).length >= 2);
      const before = await stats();
      const voiceSenders = senderSnapshot(), allocated = [];
      check(voiceSenders.size === 1, 'the existing voice owns one live sender');
      const allocate = left.pc.addTransceiver.bind(left.pc);
      let rejectedAllocations = 0;
      left.pc.addTransceiver = (track, options) => {
        if (allocated.length === 1) {
          left.pc.addTransceiver = allocate;
          rejectedAllocations += 1;
          throw new DOMException('Controlled second screen sender allocation failure', 'OperationError');
        }
        const transceiver = allocate(track, options);
        allocated.push({ sender: transceiver.sender, track: transceiver.sender.track });
        return transceiver;
      };
      try {
        left.setOutgoing(new Map([['voice', voice], ['failed-screen', { kind: 'screen', stream: new MediaStream([video, audio]) }]]));
      } finally { left.pc.addTransceiver = allocate; }
      const allocationErrors = async () => JSON.parse(await exportBrowserDebug()).events
        .filter(row => row.event === 'sender-attach-failed' && row.details.flowId === 'failed-screen')
        .map(row => row.details.error.name);
      const errors = await allocationErrors();
      check(rejectedAllocations === 1 && errors.length === 1 && errors[0] === 'OperationError', 'the second screen allocation fails once at the current platform boundary');
      check(allocated.length === 1, 'one screen sender was allocated before the failure');
      check(failures.length === 1 && failures[0] === 'failed-screen', 'only the failed flow reports allocation failure');
      check(retainsOnly(voiceSenders) && allocated.every(({ sender, track }) => !sender.track
        && track.readyState === (track.kind === 'video' ? 'ended' : 'live')),
        'the partial sender was not rolled back or its track ownership was violated');
      check([audio, video, secondVideo, candidateVideo].every(track => track.readyState === 'live'), 'allocation failure stopped a source track');
      const failed = { kind: 'screen', stream: new MediaStream([video]) };
      const afterAllocation = left.pc.getSenders();
      for (let repeat = 0; repeat < 3; repeat++) left.setOutgoing(new Map([['voice', voice], ['failed-screen', failed]]));
      check((await allocationErrors()).length === 1 && retainsOnly(voiceSenders) && left.pc.getSenders().length === afterAllocation.length,
        'same failed lease was allocated again');
      const good = { kind: 'screen', stream: new MediaStream([secondVideo]) };
      left.setOutgoing(new Map([['voice', voice], ['failed-screen', failed], ['good-screen', good]]));
      await wait('a later legal screen did not receive media', async () => (await videoSample('good-screen'))?.frames > 1);
      left.setOutgoing(new Map([['voice', voice], ['good-screen', good]]));
      left.setOutgoing(new Map([['voice', voice], ['good-screen', good], ['new-screen', failed]]));
      await wait('a new lease could not allocate the retired flow source', async () => (await videoSample('new-screen'))?.frames > 0);
      const pictureBefore = await videoSample('new-screen');
      await wait('new lease picture did not advance on its own receiver', async () => {
        const next = await videoSample('new-screen'); return next?.id === pictureBefore.id && next.frames > pictureBefore.frames;
      });
      await left.sendData('control', 'after-allocation-failure');
      await wait('voice or base stopped after a flow allocation failure', async () => received.includes('after-allocation-failure') && advancing(before, await stats()));
      check(failures.length === 1 && left.pc.connectionState === 'connected' && right.pc.connectionState === 'connected', 'flow allocation failed the shared pair');

      await wait('pair did not finish its existing negotiation', () => left.pc.signalingState === 'stable' && right.pc.signalingState === 'stable');
      const liveVideo = await videoSample('new-screen'), liveAudio = await stats();
      const stableSenders = senderSnapshot();
      const install = left.pc.setLocalDescription.bind(left.pc);
      let rejectedOffers = 0;
      left.pc.setLocalDescription = async (...args) => {
        left.pc.setLocalDescription = install;
        rejectedOffers += 1;
        throw new DOMException('Controlled local offer allocation failure', 'OperationError');
      };
      const candidate = { kind: 'screen', stream: new MediaStream([candidateVideo]) };
      const offered = new Map([['voice', voice], ['good-screen', good], ['new-screen', failed], ['failed-offer', candidate]]);
      left.setOutgoing(offered);
      const candidateSenders = [...senderSnapshot()].filter(([sender, track]) => stableSenders.get(sender) !== track);
      check(candidateSenders.length === 1 && candidateSenders[0][1].kind === 'video', 'the candidate owns a distinct allocated video sender before its offer');
      await wait('the unnegotiated candidate did not report its own failure', () => failures.includes('failed-offer'));
      check(rejectedOffers === 1 && !failures.includes('pair'), 'a local offer failure retired the established pair');
      check(retainsOnly(stableSenders), 'an established sender was retired with the candidate');
      check(candidateSenders.every(([sender, track]) => !sender.track && track.readyState === 'ended')
        && candidateVideo.readyState === 'live', 'failed candidate sender or its clone was retained, or its source stopped');
      const afterOffer = left.pc.getSenders();
      for (let repeat = 0; repeat < 3; repeat++) left.setOutgoing(offered);
      check(retainsOnly(stableSenders) && left.pc.getSenders().length === afterOffer.length,
        'unchanged rejected demand was allocated again');
      await left.sendData('control', 'after-offer-failure');
      await wait('existing picture, voice or base stopped after the rejected offer', async () => {
        const next = await videoSample('new-screen');
        return next?.id === liveVideo.id && next.frames > liveVideo.frames
          && advancing(liveAudio, await stats()) && received.includes('after-offer-failure');
      });
      offered.delete('failed-offer'); offered.set('recovered-screen', candidate);
      left.setOutgoing(offered);
      await wait('a later real media request could not negotiate', async () => (await videoSample('recovered-screen'))?.frames > 1);
      check(failures.length === 2 && left.pc.connectionState === 'connected' && right.pc.connectionState === 'connected', 'retry damaged the established pair');
      check([audio, video, secondVideo, candidateVideo].every(track => track.readyState === 'live'), 'recovery stopped an original source track');
      return { passed: true, error: errors[0], rejectedAllocations, rolledBackSenders: allocated.length,
        failures, before, after: await stats(), baseMessage: true,
        retiredLeaseReallocated: true, localOffer: { rejectedOffers, oldPicture: liveVideo, resumed: await videoSample('recovered-screen') } };
    } finally {
      left?.close(); right?.close(); clearInterval(timer);
      for (const element of consumers) { element.pause(); element.srcObject = null; element.remove(); }
      for (const track of [audio, video, secondVideo, candidateVideo]) track.stop(); oscillator.stop(); oscillator.disconnect(); await context.close();
    }
  })()`);
  await writeFile(join(output, 'sender-allocation-result.json'), JSON.stringify(result, null, 2));
  return result;
}

async function branchShortcut(initial) {
  const host = 1, relay = 2, source = 3, viewer = 4, watchers = [relay, viewer];
  await Promise.all(watchers.map(index => evaluate(index, 'window.__channelProbe.observeQuality()')));
  const room = await action(host, "createRoom({name:'Branch shortcut',icon:'couch',access:'public',hidden:false})");
  await openListedRoom(host, 'Branch shortcut');
  // A pooled carrier may already be live when we enter the room. Force the
  // downstream watcher to reach both the source and host through the relay.
  const withhold = async (index, remote) => {
    const peerId = JSON.stringify(initial[remote].sessionId);
    const retired = await evaluate(index, `(() => {
      window.__channelProbe.blockPeer(${peerId});
      const peer = [...window.__channelGate.session.media.peers.values()].find(peer => peer.plan.peerId === ${peerId});
      if (!peer) return null;
      peer.transport.pc.close(); peer.transport.fail();
      return peer.plan.id;
    })()`);
    if (retired) await until('previous direct carrier retires', () => view(index), value =>
      !value.state.pairs.some(pair => pair.id === retired));
  };
  const release = (index, remote) => evaluate(index, `(() => {
    const id = ${JSON.stringify(initial[remote].sessionId)};
    window.__channelProbe.unblockPeer(id);
    for (const peer of window.__channelGate.session.media.peers.values()) if (peer.plan.peerId === id) peer.transport.resync();
  })()`);
  for (const index of [source, relay, viewer]) await openListedRoom(index, 'Branch shortcut');
  await withhold(viewer, source);
  await withhold(viewer, host);
  for (const index of [host, relay, source, viewer]) await action(index, `joinVoice(${JSON.stringify(room)}, ${index === host || index === relay})`);
  const viewerVoice = await voicePublication(viewer, room, initial[viewer].sessionId);
  const sourceVoice = await voicePublication(source, room, initial[source].sessionId);
  await audioProgressing(viewer, sourceVoice); await audioProgressing(source, viewerVoice);
  // A live voice flow proves which pair is carrying media. No room byte grant is needed.
  const carrier = async (index, peer, voice) => {
    const pair = (await view(index)).state.pairs.find(pair => pair.peerId === initial[peer].sessionId && pair.incoming.some(flow => flow.publicationId === voice && flow.selected));
    assert(pair, 'voice reaches its watcher through the expected carrier');
    return { index, id: pair.id, voice };
  };
  const base = await Promise.all([
    carrier(host, source, sourceVoice), carrier(relay, source, sourceVoice), carrier(viewer, relay, sourceVoice),
  ]);
  const inspect = (index, publication) => evaluate(index, `window.__channelProbe.screen(${JSON.stringify(publication)})`);
  const clickFullscreen = async (publication, flowId) => {
    const video = `video[data-flow-id="${flowId}"]`;
    await browser(viewer, 'hover', video);
    await until('the current player exposes its playback controls', () => evaluate(viewer, `(() => {
      const controls = document.querySelector(${JSON.stringify(video)})?.parentElement?.querySelector('.c3-mini-controls');
      if (!controls) return false;
      const style = getComputedStyle(controls);
      return Number(style.opacity) > 0 && style.pointerEvents !== 'none';
    })()`), value => value === true);
    const input = (await inspect(viewer, publication)).inputs.find(input => input.flowId === flowId);
    assert(input?.fullscreenControl && !input.fullscreenControl.disabled, 'the current player exposes its fullscreen action');
    await browser(viewer, 'click', `.c3-video:has(> video[data-flow-id="${flowId}"]) .c3-mini-controls button[aria-label=${JSON.stringify(input.fullscreenControl.label)}]`);
  };
  const records = [];
  await evaluate(source, 'window.__channelProbe.captureAudio(true)');
  try {
    for (const mode of ['timeout', 'unwatch', 'commit']) {
      // Keep the host as a real viewer too: the source's other admitted output
      // stays occupied after internal commit, rather than starting a later leaf shortcut.
      const publication = await capturedScreen(source, room);
      await evaluate(source, `window.__channelProbe.stallVideo(${JSON.stringify(publication)}, ${JSON.stringify(initial[relay].sessionId)}, true)`);
      await evaluate(relay, `window.__channelProbe.stallVideo(${JSON.stringify(publication)}, ${JSON.stringify(initial[viewer].sessionId)}, true)`);
      try {
        const direct = async limit => {
          await action(source, `setScreenDirectLimit(${JSON.stringify(publication)}, ${limit})`);
          await until('direct limit applied', () => view(source), value => value.state.publications.some(p => p.id === publication && p.directLimit === limit));
        };
        // Admit source → host → relay → viewer before opening a second source slot.
        await direct(1);
        await action(host, `watch(${JSON.stringify(publication)})`);
        await playing(host, publication);
        for (const index of watchers) {
          await action(index, `watch(${JSON.stringify(publication)})`);
          await playing(index, publication);
        }
        await until('all three subscriptions precede the shortcut', () => Promise.all([host, ...watchers].map(view)), values =>
          values.every(value => value.state.subscriptions.includes(publication)));
        // Control only the incumbent output before the direct trial starts.
        // Capture and other output profiles remain at the original ceiling.
        const frameLimit = await until('source installs the controlled incumbent sender', () => evaluate(source,
          `window.__channelProbe.limitVideo(${JSON.stringify(publication)}, ${JSON.stringify(initial[host].sessionId)}, 5, 4)`), value => !!value);
        assert.deepEqual(frameLimit.after.settings, frameLimit.before.settings, 'output limits do not constrain the capture');
        assert.deepEqual(frameLimit.after.others, frameLimit.before.others, 'other video outputs keep their own profiles');
        assert.deepEqual(frameLimit.after.profile, { ...frameLimit.before.profile, resolution: { width: 160, height: 90 }, maxFramerate: 5 });
        const hostInput = (await view(host)).state.pairs.flatMap(pair => pair.incoming.filter(flow => flow.publicationId === publication)
          .map(flow => ({ flowId: flow.id, pairId: pair.id, peerId: pair.peerId })))[0];
        assert.equal(hostInput.peerId, initial[source].sessionId);
        assert.equal(frameLimit.flowId, hostInput.flowId);
        await direct(2);
        const pending = await until('internal relay and downstream viewer both install shadow inputs', () => Promise.all(watchers.map(view)), values =>
          values.every(value => value.state.pairs.some(pair => pair.incoming.some(flow => flow.publicationId === publication && !flow.selected))));
        const branches = pending.map((value, offset) => {
          const inputs = value.state.pairs.flatMap(pair => pair.incoming.filter(flow => flow.publicationId === publication).map(flow => ({ ...flow, pairId: pair.id, peerId: pair.peerId })));
          return { index: watchers[offset], incumbent: inputs.find(flow => flow.selected), candidate: inputs.find(flow => !flow.selected) };
        });
        const [internal, downstream] = branches;
        assert.equal(internal.incumbent.peerId, initial[host].sessionId);
        assert.equal(internal.candidate.peerId, initial[source].sessionId);
        assert.equal(downstream.incumbent.peerId, initial[relay].sessionId);
        assert.equal(downstream.candidate.pairId, downstream.incumbent.pairId, 'two lineages share the existing relay-viewer physical pair');
        assert.equal(downstream.incumbent.inputFlowId, internal.incumbent.id);
        assert.equal(downstream.candidate.inputFlowId, internal.candidate.id);
        const sourceFault = await until('the source shadow video sender stops actual RTP', () => sample(source), value =>
          value.videoStall?.flowId === internal.candidate.id && value.videoStall.connected);
        assert.equal(sourceFault.videoStall.bytes, 0, 'the source candidate emits no RTP while the incumbent stays live');
        const decoded = () => Promise.all(branches.map(branch => evaluate(branch.index,
          `window.__channelProbe.decodedVideo(${JSON.stringify(publication)}, ${JSON.stringify(branch.incumbent.id)})`)));
        const baseline = { before: await until('both incumbents decode the controlled dimensions', decoded, values =>
          values.every(value => value?.frames > 0 && value.width > 0 && value.width <= 160 && value.height > 0 && value.height <= 90)) };
        await new Promise(resolve => setTimeout(resolve, 2_000));
        try {
          baseline.after = await decoded();
          baseline.after.forEach((value, offset) => {
            const before = baseline.before[offset];
            assert(value?.id === before.id, 'the baseline samples the same incumbent receiver');
            assert.equal(value.width, before.width); assert.equal(value.height, before.height);
            const frames = value.frames - before.frames, elapsedMs = value.timestamp - before.timestamp;
            assert(frames > 0 && elapsedMs > 0 && Math.round(frames * 1000 / elapsedMs) <= 5,
              `the controlled incumbent must advance at up to 5 fps before the candidate starts (viewer ${offset}, ${frames} frames in ${elapsedMs} ms)`);
          });
        } catch (error) {
          // Save both readings before stopScreen retires the receivers. Keep identifiers and absolute clocks out.
          const number = value => Number.isFinite(value) ? value : null;
          const sample = value => value && { frames: number(value.frames), width: number(value.width), height: number(value.height) };
          const windows = baseline.before.map((before, offset) => {
            const after = baseline.after?.[offset];
            return { role: offset === 0 ? 'relay' : 'viewer', before: sample(before), after: sample(after) ?? null,
              elapsedMs: after ? after.timestamp - before.timestamp : null, sameReceiver: after ? after.id === before.id : null };
          });
          await writeFile(join(output, 'base-branch-fps-failure.json'), JSON.stringify({ mode, windows }, null, 2))
            .catch(() => console.error('Could not save the incumbent frame windows'));
          throw error;
        }
        await Promise.all(watchers.map(index => progressing(index, publication)));
        const beforeRelease = await Promise.all(watchers.map(index => inspect(index, publication)));
        beforeRelease.forEach((value, offset) => {
          assert.equal(value.inputs.find(input => input.selected)?.flowId, branches[offset].incumbent.id);
          assert(!value.flowStates.some(proof => proof.flowId === branches[offset].candidate.id && proof.state === 'switch_ready'));
        });
        if (mode === 'commit') {
          await Promise.all(branches.map(branch => evaluate(branch.index, `(() => {
            const video = document.querySelector('video[data-flow-id="${branch.incumbent.id}"]');
            const slider = video.closest('.c3-video').querySelector('.c3-mini-volume input[type="range"]');
            if (!slider) throw new Error('screen volume control unavailable');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, '0.35');
            slider.dispatchEvent(new Event('input', { bubbles: true })); slider.dispatchEvent(new Event('change', { bubbles: true }));
          })()`)));
          await clickFullscreen(publication, downstream.incumbent.id);
          await until('downstream incumbent enters container fullscreen', () => inspect(viewer, publication), value => value.inputs.some(input => input.flowId === downstream.incumbent.id && input.fullscreen));
          await browser(viewer, 'click', '.c3-video:fullscreen .c3-mini-controls button:first-child');
          await until('downstream incumbent pauses before selection', () => inspect(viewer, publication), value => value.inputs.some(input => input.flowId === downstream.incumbent.id && input.paused));
        }
        // A relay needs actual decoded input before it can select its output codec.
        await evaluate(source, 'window.__channelProbe.restoreVideo()');
        const downstreamFault = await until('the relay shadow video sender stops actual RTP', () => sample(relay), value =>
          value.videoStall?.flowId === downstream.candidate.id && value.videoStall.connected);
        assert.equal(downstreamFault.videoStall.bytes, 0, 'the downstream candidate emits no RTP while the incumbent shares its live PC');
        const held = await until('both candidate consumers exist before they are selected', () => Promise.all(watchers.map(index => inspect(index, publication))), values =>
          values.every((value, offset) => value.inputs.some(input => input.flowId === branches[offset].candidate.id && input.elementId)));
        held.forEach((value, offset) => assert.equal(value.inputs.find(input => input.selected)?.flowId, branches[offset].incumbent.id));
        const warm = held.map((value, offset) => value.inputs.find(input => input.flowId === branches[offset].candidate.id));
        assert(warm.every(input => input?.elementId), 'both candidate consumers exist before they are selected');
        const warmOutput = held[0].outputs.find(output => output.flowId === downstream.candidate.id);
        assert.equal(warmOutput.inputFlowId, internal.candidate.id);
        assert.equal(warmOutput.senders.length, 2, 'the shadow output forwards its own video and source audio');
        if (mode !== 'commit') {
          const firstReady = await until('relay proves its candidate but cannot commit for the stalled downstream viewer', () => inspect(relay, publication), value =>
            value.flowStates.some(proof => proof.flowId === internal.candidate.id && proof.state === 'switch_ready'));
          const readyAt = firstReady.flowStates.find(proof => proof.flowId === internal.candidate.id && proof.state === 'switch_ready').time;
          assert.equal(firstReady.inputs.find(input => input.selected)?.flowId, internal.incumbent.id);
          const blocked = await inspect(viewer, publication);
          assert.equal(blocked.inputs.find(input => input.selected)?.flowId, downstream.incumbent.id);
          assert(!blocked.flowStates.some(proof => proof.flowId === downstream.candidate.id && proof.state === 'switch_ready'));
          if (mode === 'unwatch') await action(viewer, `unwatch(${JSON.stringify(publication)})`);
          await until('expiry or a changed watcher cohort cancels the entire shadow branch', () => Promise.all(watchers.map(view)), values =>
            values.every((value, offset) => !value.state.pairs.some(pair => pair.incoming.some(flow => flow.id === branches[offset].candidate.id))
              && (mode === 'unwatch' && offset === 1 ? !value.state.subscriptions.includes(publication)
                : value.state.pairs.some(pair => pair.incoming.some(flow => flow.id === branches[offset].incumbent.id && flow.selected)))), 25_000);
          records.push({ mode, branches, frameLimit, baseline, sourceFault, downstreamFault, firstSwitchReadyAt: readyAt, expiredAfterReadyMs: Date.now() - readyAt,
            elapsedMs: Date.now() - sourceFault.videoStall.startedAt });
          await Promise.all((mode === 'unwatch' ? [relay] : watchers).map(index => progressing(index, publication)));
        } else {
          await evaluate(relay, 'window.__channelProbe.restoreVideo()');
          const selected = await until('both watchers adopt the prepared shadow cohort', () => Promise.all(watchers.map(index => inspect(index, publication))), values =>
            values.every((value, offset) => value.inputs.some(input => input.flowId === branches[offset].candidate.id && input.selected && input.displayed === 'true' && input.composited === 'true')), 25_000);
          await writeFile(join(output, 'base-branch-commit-observed.json'), JSON.stringify({ branches, frameLimit, baseline, sourceFault, downstreamFault, beforeRelease, held, selected }, null, 2));
          const adopted = selected.map((value, offset) => value.inputs.find(input => input.flowId === branches[offset].candidate.id));
          adopted.forEach((input, offset) => {
            assert.equal(input.elementId, warm[offset].elementId, 'commit adopts the prewarmed DOM element');
            assert.equal(input.streamId, warm[offset].streamId, 'commit retains the exact candidate srcObject');
            assert(Math.abs(input.volume - .35) < .01, 'both viewers retain volume');
            const proofs = selected[offset].flowStates.filter(proof => proof.flowId === branches[offset].candidate.id);
            assert(proofs.some(proof => proof.state === 'decoded') && proofs.some(proof => proof.state === 'switch_ready'));
            const incumbent = held[offset].inputs.find(input => input.selected);
            const approved = selected[offset].qualitySamples.findLast(sample => sample.result === 'approved'
              && sample.current?.trackIdentifier === incumbent.video[0] && sample.candidate?.trackIdentifier === input.video[0]);
            assert(approved && approved.current.frameWidth === incumbent.width && approved.current.frameHeight === incumbent.height,
              'the positive comparison retains the incumbent decoded dimensions');
            assert(input.audioObjects.length === 1 && selected[offset].audioOwners.includes(input.audioObjects[0]));
            assert(incumbent.audioObjects.every(id => !selected[offset].audioOwners.includes(id)), 'the old source audio graph is retired');
          });
          assert(adopted[1].paused && adopted[1].fullscreen, 'commit preserves pause and the fullscreen container');
          assert(!adopted[0].paused, 'the relay viewer continues playing');
          const adoptedOutput = selected[0].outputs.find(output => output.flowId === downstream.candidate.id);
          const outputIdentity = output => ({ flowId: output.flowId, inputFlowId: output.inputFlowId, pairId: output.pairId,
            peerId: output.peerId, streamId: output.streamId, wrapperId: output.wrapperId,
            senders: output.senders.map(sender => ({ id: sender.id, pcIndex: sender.pcIndex, mid: sender.mid,
              source: { id: sender.source?.id, objectId: sender.source?.objectId, kind: sender.source?.kind } })) });
          assert(warmOutput.senders.every(sender => sender.source), 'the prepared senders expose their actual logical sources');
          assert.deepEqual(outputIdentity(adoptedOutput), outputIdentity(warmOutput),
            'commit preserves the shadow flow, wrapper, sender objects and logical sources');
          assert.equal(warmOutput.selected, false);
          assert.equal(adoptedOutput.selected, true);
          assert(adoptedOutput.senders.every(sender => sender.connectionState === 'connected'
            && sender.source?.readyState === 'live' && sender.track.readyState === 'live'), 'the committed senders and logical sources remain live');
          await until('commit retires only the old media branch', () => Promise.all(watchers.map(view)), values =>
            values.every((value, offset) => !value.state.pairs.some(pair => pair.incoming.some(flow => flow.id === branches[offset].incumbent.id))));
          await browser(viewer, 'screenshot', join(output, 'base-shortcut-fullscreen.png'));
          await browser(viewer, 'click', '.c3-video:fullscreen .c3-mini-controls button:first-child');
          await Promise.all(watchers.map(index => progressing(index, publication)));
          await clickFullscreen(publication, downstream.candidate.id);
          await until('downstream candidate leaves container fullscreen', () => inspect(viewer, publication), value =>
            value.inputs.some(input => input.flowId === downstream.candidate.id && !input.fullscreen));
          records.push({ mode, branches, frameLimit, baseline, sourceFault, downstreamFault, warm, warmOutput, adopted,
            quality: selected.map(value => value.qualitySamples), proofs: selected.map(value => value.flowStates) });
        }
        for (const before of base) assert((await view(before.index)).state.pairs.some(pair => pair.id === before.id
          && pair.incoming.some(flow => flow.publicationId === before.voice && flow.selected)), 'existing voice carrier retains its live path');
        assert((await view(host)).state.pairs.some(pair => pair.id === hostInput.pairId
          && pair.incoming.some(flow => flow.id === hostInput.flowId && flow.selected)), 'the host keeps its original source input');
        await progressing(host, publication);
        await audioProgressing(viewer, sourceVoice); await audioProgressing(source, viewerVoice);
      } finally {
        await evaluate(viewer, 'document.fullscreenElement ? document.exitFullscreen() : undefined');
        await action(source, `stopScreen(${JSON.stringify(publication)})`);
      }
    }
  } finally {
    await evaluate(source, 'window.__channelProbe.captureAudio(false)');
    await release(viewer, source);
    await release(viewer, host);
    for (const index of [viewer, source, relay, host]) await action(index, `leaveVoice(${JSON.stringify(room)})`);
    for (const index of [host, relay, source, viewer]) await openListedRoom(index, 'Living room');
  }
  for (const index of [host, relay, source, viewer]) await assertNoError(index, 'internal branch handover');
  await writeFile(join(output, 'base-branch-shortcut.json'), JSON.stringify({ passed: true, records }, null, 2));
  return records;
}

async function stalledScreenRecovery(initial) {
  const [relay, source, viewer] = [0, 1, 2];
  const endpoints = [source, viewer, relay];
  const byteChannels = value => value.channels.filter(c => c.label === "piik-room" || c.label === "piik-file");
  // The allocation fault test already closed its own, unrelated data channels.
  const prior = (await Promise.all(endpoints.map(sample))).map(byteChannels);
  assert(prior.every(channels => channels.every(c => c.state === "closed")));
  const room = await action(source, "createRoom({name:'Media timeout',icon:'couch',access:'public',hidden:false})");
  for (const index of [source, viewer, relay]) await openListedRoom(index, "Media timeout");
  for (const index of [source, viewer]) await action(index, `joinVoice(${JSON.stringify(room)})`);
  const voiceIds = await Promise.all([source, viewer].map(index => voicePublication(viewer, room, initial[index].sessionId)));
  const checkVoice = () => Promise.all([audioProgressing(viewer, voiceIds[0]), audioProgressing(source, voiceIds[1])]);
  const base = value => value.state.pairs.find(pair => pair.peerId === initial[source].sessionId
    && pair.incoming.some(flow => flow.publicationId === voiceIds[0])
    && pair.outgoing.some(flow => flow.publicationId === voiceIds[1]));
  const flowIds = pair => [...pair.incoming, ...pair.outgoing].filter(flow => voiceIds.includes(flow.publicationId)).map(flow => flow.id).sort();
  const original = base(await until("direct two-way call", () => view(viewer), base));
  const before = await checkVoice();
  const publication = await capturedScreen(source, room);
  try {
    await action(relay, `watch(${JSON.stringify(publication)})`);
    await progressing(relay, publication);
    await evaluate(source, `window.__channelProbe.stallVideo(${JSON.stringify(publication)}, ${JSON.stringify(initial[viewer].sessionId)})`);
    await action(viewer, `watch(${JSON.stringify(publication)})`);
    const stalled = await until("only the new video sender is stalled", () => sample(source), value =>
      value.videoStall?.flowId || value.videoStall?.error);
    const fault = stalled.videoStall;
    assert.equal(fault.error, undefined);
    assert.equal(fault.pairId, original.id);
    const checkFault = value => {
      const current = value.videoStall;
      assert.equal(current.flowId, fault.flowId);
      assert(current.connected && current.active.length && current.active.every(active => !active));
      assert(!current.roomOpen);
      assert.deepEqual(byteChannels(value), prior[0]);
      assert.equal(current.bytes, 0);
    };
    const assertVoice = value => {
      const pair = base(value);
      assert.equal(pair?.id, original.id);
      assert.deepEqual(flowIds(pair), flowIds(original));
    };
    checkFault(stalled);
    const during = await checkVoice();
    assert.deepEqual(during.map(x => x.trackId), before.map(x => x.trackId));
    const path = value => value.state.pairs.flatMap(pair => pair.incoming
      .filter(flow => flow.publicationId === publication).map(flow => ({ ...flow, peer: pair.peerId })));
    await until("unproved picture uses the speech connection", () => view(viewer), value =>
      path(value).some(flow => flow.id === fault.flowId));
    assert.equal((await picture(viewer, publication)).frames, 0);
    let observations = 0, lastStalledMs = 0;
    let midpoint;
    const repaired = await until("only the timed-out video moves to the playing relay", async () => {
      const value = await view(viewer);
      assertVoice(value);
      if (path(value).some(flow => flow.id === fault.flowId)) {
        const current = await sample(source);
        // Check every observation while this flow is still installed. Retirement can race getStats.
        if (path(await view(viewer)).some(flow => flow.id === fault.flowId)) {
          checkFault(current);
          lastStalledMs = Date.now() - fault.startedAt;
          observations++;
          if (lastStalledMs >= 10_000 && !midpoint) midpoint = await checkVoice();
        }
      }
      return value;
    }, value => !path(value).some(flow => flow.id === fault.flowId)
      && path(value).some(flow => flow.selected && flow.peer === initial[relay].sessionId), 35_000);
    const elapsedMs = Date.now() - fault.startedAt;
    assert(midpoint && lastStalledMs >= 18_000, "video must spend the first-picture timeout without RTP");
    const [, , after] = await Promise.all([progressing(viewer, publication), progressing(relay, publication), checkVoice()]);
    for (const point of [midpoint, after]) assert.deepEqual(point.map(x => x.trackId), before.map(x => x.trackId));
    const all = await Promise.all([source, viewer, relay].map(sample));
    assert.deepEqual(all.map(byteChannels), prior);
    assert(!all[1].flowFailures.some(item => item.flowId === fault.flowId), "no early receiver rejection");
    const settled = await view(viewer);
    assertVoice(settled);
    assert(path(settled).some(flow => flow.selected && flow.peer === initial[relay].sessionId));
    const result = { passed: true, elapsedMs, lastStalledMs, observations,
      videoRecoveredViaRelay: path(repaired).some(flow => flow.selected && flow.peer === initial[relay].sessionId),
      stalledBytes: fault.bytes, voiceFlowsRetained: flowIds(original).length, roomData: false, voiceSamples: [before, during, midpoint, after].map(point => point.map(item => item.reports.map(report => report.samples))) };
    return { ...result, retiredFlow: fault.flowId, retainedBasePair: original.id, bidirectionalVoice: true,
      blockedVideoBytes: fault.bytes, replacement: repaired.state.pairs.flatMap(pair => pair.incoming
        .filter(flow => flow.publicationId === publication)
        .map(flow => ({ pairId: pair.id, peerId: pair.peerId, flowId: flow.id }))) };
  } finally {
    await evaluate(source, "window.__channelProbe.restoreVideo()");
    await action(source, `stopScreen(${JSON.stringify(publication)})`);
    for (const index of [viewer, source]) await action(index, `leaveVoice(${JSON.stringify(room)})`);
  }
}

async function bytePath(initial) {
  const [relay, source, viewer] = [0, 1, 2];
  const room = await action(source, "createRoom({name:'Byte route',icon:'couch',access:'public',hidden:false})");
  const key = JSON.stringify(room), body = "Bytes through a second path";
  for (const index of [source, viewer, relay]) await action(index, `browse(${key})`);
  const publication = await capturedScreen(source, room);
  await action(viewer, `watch("${publication}")`);
  await playing(viewer, publication);
  const original = (await view(viewer)).state.pairs.find(pair => pair.peerId === initial[source].sessionId
    && pair.incoming.some(flow => flow.publicationId === publication && flow.selected));
  assert(original, "screen is direct before adding file demand");
  const flowId = original.incoming.find(flow => flow.publicationId === publication && flow.selected).id;
  const steady = async () => {
    await progressing(viewer, publication);
    assert((await view(viewer)).state.pairs.some(pair => pair.id === original.id
      && pair.incoming.some(flow => flow.id === flowId && flow.selected)), "file repair preserves the selected picture lease");
  };
  for (const index of [source, viewer]) await action(index, `joinVoice(${key})`);
  const speakers = await Promise.all([source, viewer].map(index => voicePublication(index, room, initial[index].sessionId)));
  const speech = async () => Promise.all([viewer, source].map(async (index, i) => {
    const publicationId = speakers[i];
    await audioProgressing(index, publicationId);
    const pair = (await view(index)).state.pairs.find(p => p.id === original.id);
    const incoming = pair?.incoming.find(f => f.selected && f.publicationId === publicationId);
    assert(incoming, "speech shares the original picture connection");
    return { flow: incoming.id, track: await voiceTrack(index, publicationId) };
  }));
  const originalSpeech = await speech();
  await action(source, `sendMessage(${key}, { id: crypto.randomUUID(), text: "", files: [{id:crypto.randomUUID(), file:new File([${JSON.stringify(body)}], "route.txt", {type:"text/plain"})}] })`);
  const message = await until("viewer receives the confirmed attachment", () => evaluate(viewer,
    `${hook}.snapshot().messagesByRoom[${key}]?.find(message => message.attachments[0]?.name === "route.txt")`), Boolean);
  const file = { roomId: room, messageSeq: message.seq, attachmentId: message.attachments[0].id };
  const idle = async () => (await Promise.all([source, relay, viewer].map(view))).every(value =>
    !value.state.files.some(plan => plan.roomId === room) && !value.state.pairs.some(pair => pair.rooms.includes(room)));
  assert(await idle(), "a readable copy alone grants no data channel");
  // Hold the original read until the same transfer has a new upstream.
  await evaluate(source, `(() => {
    const files = ${hook}.session.attachments, read = files.read;
    const gate = new Promise(resolve => { window.releaseRead = () => { delete files.read; delete window.pendingRead; delete window.releaseRead; resolve(); }; });
    files.read = async (...args) => {
      if (args[0].attachmentId === "${file.attachmentId}") { window.pendingRead = true; await gate; }
      return read.apply(files, args);
    };
  })()`);
  const route = async () => {
    const { state } = await view(viewer);
    const plan = state.files.find(plan => plan.attachment.id === file.attachmentId);
    return { upstream: plan?.upstream, pairs: state.pairs.filter(pair => pair.rooms.includes(room)).map(pair => pair.id) };
  };
  let direct, repaired;
  try {
    await evaluate(viewer, `(() => {
      window.receivedFile = ${hook}.session.attachments.content(${JSON.stringify(file)}, ${JSON.stringify(message.attachments[0])},
        new AbortController().signal).then(file => file.text()).catch(error => ({error: String(error)}));
    })()`);
    direct = await until("file reuses the picture connection", route, path =>
      path.upstream === initial[source].sessionId && path.pairs.includes(original.id));
    await until("source receives an actual byte request", () => evaluate(source, "window.pendingRead"), Boolean);
    const channel = `${hook}.session.media.peers.get("${original.id}").transport.channel`;
    assert(await evaluate(viewer, `(() => { const c = ${channel}; return c?.label === 'piik-room' && c.readyState === 'open'; })()`));
    await evaluate(viewer, `${channel}.close()`);
    repaired = await until("file switches upstream after room channel loss", route, path =>
      path.upstream === initial[relay].sessionId && path.pairs.length === 1 && !path.pairs.includes(original.id));
    assert((await view(relay)).state.files.some(plan => plan.attachment.id === file.attachmentId
      && plan.upstream === initial[source].sessionId && plan.downstream.includes(initial[viewer].sessionId) && !plan.receiving));
    await steady();
    assert.deepEqual(await speech(), originalSpeech);
  } finally {
    await evaluate(source, "window.releaseRead()");
  }
  assert.equal(await evaluate(viewer, "window.receivedFile.finally(() => { delete window.receivedFile; })"), body);
  await until("completed transfer releases every data grant", idle, Boolean);
  await steady();
  assert.deepEqual(await speech(), originalSpeech);
  for (const index of [source, viewer]) await action(index, `leaveVoice(${key})`);
  await action(source, `stopScreen("${publication}")`);
  for (const index of [source, viewer, relay]) await action(index, 'browse("")');
  await writeFile(join(output, "byte-path.json"), JSON.stringify({ passed: true, direct, repaired, flowId, originalSpeech, bytes: body.length, grantsReleased: true }, null, 2));
}

async function voicePath(initial) {
  const left = 1, relay = 2, right = 3, peers = [left, relay, right];
  const id = index => initial[index].sessionId;
  const views = () => Promise.all(peers.map(view));
  const pair = (v, index) => v.state.pairs.find(p => p.peerId === id(index));
  const noGrants = values => values.every(v => v.state.pairs.every(p => !p.rooms.length));
  const noMicrophone = async index => !(await sample(index)).captures.some(t => t.kind === "audio" && t.state === "live");
  const original = await action(relay, "createRoom({name:'Picture room',icon:'couch',access:'public',hidden:false})");
  for (const index of [relay, left]) await openListedRoom(index, "Picture room");
  await evaluate(relay, "window.__channelProbe.captureAudio(true)");
  let screen;
  try { screen = await capturedScreen(relay, original); }
  finally { await evaluate(relay, "window.__channelProbe.captureAudio(false)"); }
  await action(left, 'watch(' + JSON.stringify(screen) + ')');
  await playing(left, screen);
  const picturePair = pair(await view(left), relay);
  const pictureFlow = picturePair.incoming.find(f => f.publicationId === screen && f.selected);
  assert(pictureFlow);
  const checkPicture = async () => {
    const p = pair(await view(left), relay);
    assert.equal(p.id, picturePair.id);
    assert(p.incoming.some(f => f.id === pictureFlow.id && f.selected));
    await progressing(left, screen);
    await audioProgressing(left, screen);
  };

  const room = await action(left, "createRoom({name:'Voice path',icon:'couch',access:'public',hidden:false})");
  for (const index of peers) await openListedRoom(index, "Voice path");
  const roomArg = JSON.stringify(room);
  // Standby pairs carry no room byte grant. Block direct signaling and retire any prewarmed direct carrier.
  const ready = await until("both speakers have a pooled path to the relay", views, ([a, b, c]) =>
    pair(a, relay) && pair(c, relay) && pair(b, left) && pair(b, right));
  assert(noGrants(ready));
  for (const [from, to] of [[left, right], [right, left]]) {
    await evaluate(from, 'window.__channelProbe.rejectPeer(' + JSON.stringify(id(to)) + ')');
  }
  const retired = await evaluate(left, `(() => {
    const direct = [...window.__channelGate.session.media.peers.values()].filter(peer => peer.plan.peerId === ${JSON.stringify(id(right))});
    for (const peer of direct) { peer.transport.pc.close(); peer.transport.fail(); }
    return direct.map(peer => peer.plan.id);
  })()`);
  await until("prewarmed direct pair retires", views, values =>
    values.every(v => v.state.pairs.every(p => !retired.includes(p.id))));
  for (const index of [left, right]) await action(index, 'joinVoice(' + roomArg + ', true)');
  const muted = await until("both speakers enter as listeners", views, ([a,, c]) =>
    [a, c].every(v => v.state.voice.some(m => m.roomId === room && m.sessionId === v.sessionId && m.muted)));
  assert(noGrants(muted));
  for (const index of [left, right]) assert(await noMicrophone(index));
  assert(muted.every(v => !v.state.publications.some(p => p.roomId === room && p.kind === "voice")));

  for (const index of [left, right]) await action(index, 'setMuted(' + roomArg + ', false)');
  const fromLeft = await voicePublication(left, room, id(left)), fromRight = await voicePublication(right, room, id(right));
  const carries = (v, other, dir, publication) => pair(v, other)?.[dir].some(f => f.publicationId === publication && f.selected);
  const routed = ([a, b, c]) => carries(a, relay, "outgoing", fromLeft) && carries(b, left, "incoming", fromLeft)
    && carries(b, right, "outgoing", fromLeft) && carries(c, relay, "incoming", fromLeft)
    && carries(c, relay, "outgoing", fromRight) && carries(b, right, "incoming", fromRight)
    && carries(b, left, "outgoing", fromRight) && carries(a, relay, "incoming", fromRight);
  const path = await until("bidirectional voice through a non-listener", views, routed, 35_000);
  assert(noGrants(path));
  assert(!path[1].state.voice.some(m => m.roomId === room && m.sessionId === id(relay)));
  assert(!path[1].state.subscriptions.some(p => p === fromLeft || p === fromRight));
  await Promise.all([audioProgressing(left, fromRight), audioProgressing(right, fromLeft)]);
  await until("relay plays no local voice", () => voicePlayback(relay, [fromLeft, fromRight]), values =>
    values.every(v => v.current.length > 0 && v.current.every(player => player.hidden && player.muted)));
  const voiceFlows = values => values.map(v => v.state.pairs.flatMap(p =>
    [...p.incoming, ...p.outgoing].filter(f => f.selected && [fromLeft, fromRight].includes(f.publicationId))
      .map(f => [p.id, f.id])).sort());
  const tracks = () => Promise.all([voiceTrack(left, fromRight), voiceTrack(right, fromLeft)]);
  const originalTracks = await tracks();
  const checkSpeech = async (deafened = false) => {
    await Promise.all([(deafened ? audioReceiving : audioProgressing)(left, fromRight), audioProgressing(right, fromLeft)]);
    assert(nativeVoicePlaying(await voicePlayback(right, [fromLeft])));
    assert.deepEqual(await tracks(), originalTracks);
    const current = await views();
    assert.deepEqual(voiceFlows(current), voiceFlows(path));
    assert(!current[1].state.voice.some(m => m.roomId === room && m.sessionId === id(relay)));
    assert(!current[1].state.subscriptions.some(p => p === fromLeft || p === fromRight));
  };
  // Browsing alone stops qualifying a relay when it leaves the room. Keep a share there without joining voice.
  const relayShare = await capturedScreen(relay, room);
  await openListedRoom(relay, "Picture room");
  await checkSpeech();
  await checkPicture();
  await until("remote voice is playing", () => voicePlayback(left, [fromRight]), nativeVoicePlaying);
  await voicePlayback(left, [fromRight], true);
  const screenSound = async () => (await evaluate(left, `window.__channelProbe.screen(${JSON.stringify(screen)})`)).inputs
    .find(input => input.selected);
  const before = await until("the other room's sound is playing", screenSound,
    input => input?.audio.length > 0 && !input.paused && !input.muted && input.volume === 1);
  await action(left, 'setDeafened(' + roomArg + ', true)');
  await checkVoicePlayers(left, [fromRight], true);
  await checkSpeech(true);
  const after = await screenSound();
  assert.equal(after.elementId, before.elementId);
  assert.deepEqual(after.audioObjects, before.audioObjects);
  assert(!after.paused && !after.muted && after.volume === 1);
  assert.equal(pair(await view(left), relay).id, pair(path[0], relay).id);
  await checkPicture();
  await action(left, 'setDeafened(' + roomArg + ', false)');
  await checkVoicePlayers(left, [fromRight], false);
  await checkSpeech();
  for (const index of [left, right]) await action(index, 'leaveVoice(' + roomArg + ')');
  const stopped = await until("voice retires without a stale grant", views, values => values.every(v =>
    !v.state.voice.some(m => m.roomId === room) && !v.state.publications.some(p => p.roomId === room && p.kind === "voice")
    && v.state.pairs.every(p => [...p.incoming, ...p.outgoing].every(f => ![fromLeft, fromRight].includes(f.publicationId)))));
  assert(noGrants(stopped));
  await until("leaving releases the voice player", () => voicePlayback(left, [fromRight]), voicePlayersRetired);
  for (const index of [left, right]) assert(await noMicrophone(index));
  await checkPicture();
  await action(relay, 'stopScreen(' + JSON.stringify(relayShare) + ')');
  await action(relay, 'stopScreen(' + JSON.stringify(screen) + ')');
  await until("no voice or picture work survives on standby pairs", views, values =>
    noGrants(values) && values.every(v => v.state.pairs.every(p => [...p.incoming, ...p.outgoing]
      .every(f => ![screen, fromLeft, fromRight].includes(f.publicationId)))));
  for (const index of peers) await assertNoError(index, "voice path");
  await writeFile(join(output, "voice-path.json"), JSON.stringify({ passed: true, retired: retired.length,
    originalPicturePair: picturePair.id, voiceRelayPair: pair(path[0], relay).id, relaySwitchedRooms: true, voiceFlows: voiceFlows(path), originalTracks, grants: 0 }, null, 2));
}

async function roomBase(initial) {
  const branchShortcuts = await branchShortcut(initial);
  const mediaPrepare = await stalledScreenRecovery(initial);
  await writeFile(join(output, "base-media-prepare.json"), JSON.stringify(mediaPrepare, null, 2));
  await bytePath(initial);
  await voicePath(initial);
  await writeFile(join(output, "base-result.json"), JSON.stringify({ passed: true, mediaPrepare, branchShortcuts,
    scenarios: ["listen-only admission without capture", "bidirectional voice through a non-listener",
      "deafen and room changes preserve transit and cross-room picture playback",
      "connected video without RTP times out while the original voice flows keep playing",
      "a file reuses an established picture and voice connection without a previous byte grant",
      "DataChannel loss reroutes the file without replacing healthy voice or video",
      "completed transfers release their byte grants", "last media demand retires its flows",
      "internal relay shadow lineage on a shared pair", "all watcher proofs required within their finite validity",
      "watcher change cancels the shadow cohort", "warm branch commit preserves playback and forwarding resources"] }, null, 2));
}

async function roomOwner(initial, serverRoom) {
  for (const index of [0, 2]) await action(index, `browse(${JSON.stringify(serverRoom)})`);
  await until("both Server conversation readers are installed", () => Promise.all([0, 2].map(view)), values =>
    values.every(value => value.state.channel.rooms.some(room => room.id === serverRoom && room.reading)));
  await action(0, `sendMessage(${JSON.stringify(serverRoom)}, { id: crypto.randomUUID(), text: 'Server room through the domain WebSocket' })`);
  await action(0, `loadLatestHistory(${JSON.stringify(serverRoom)}, "probe")`);
  const serverWS = (await sample(0)).conversationWS[serverRoom];
  assert(serverWS?.sent.chat > 0 && serverWS.received.chat > 0 && serverWS.sent.history > 0 && serverWS.received.history > 0,
    "Server room chat and history use the domain WebSocket");
  await until("another current reader receives the Server's confirmation", () => evaluate(2,
    `${hook}.snapshot().messagesByRoom[${JSON.stringify(serverRoom)}]`), messages => messages?.some(message => message.text === "Server room through the domain WebSocket"));
  assert((await view(0)).state.pairs.every(pair =>
    pair.rooms.length === 0 && pair.incoming.length === 0 && pair.outgoing.length === 0),
    "confirmed conversation needs no room or media lease");
  const room = await action(1, "createRoom({name:'Browser-owned room',icon:'couch',access:'private',hidden:true,password:'browser-room-password'})");
  const invite = await action(1, `createRoomInvite(${JSON.stringify(room)})`);
  await action(2, "close()");
  await evaluate(2, "localStorage.removeItem('piik.channel.credential')");
  await browser(2, "open", invite);
  await browser(2, "reload");
  await until("fresh user joins the Browser-owned private room", () => view(2), value => value.connection === "connected" &&
    value.state.channel.rooms.some(entry => entry.id === room && entry.can.includes("read")));
  await action(1, `browse(${JSON.stringify(room)})`);
  await action(2, `browse(${JSON.stringify(room)})`);
  await until("both Browser conversation readers are installed", () => Promise.all([1, 2].map(view)), values =>
    values.every(value => value.state.channel.rooms.some(entry => entry.id === room && entry.reading)));
  await action(2, `sendMessage(${JSON.stringify(room)}, { id: crypto.randomUUID(), text: 'Confirmed on B' })`);
  await until("owner receives confirmed room history", () => evaluate(1,
    `${hook}.snapshot().messagesByRoom[${JSON.stringify(room)}]`), value => value?.some(message => message.text === "Confirmed on B"));
  await action(2, `loadLatestHistory(${JSON.stringify(room)}, "probe")`);
  const initialHostedWS = await Promise.all([1, 2].map(async index => (await sample(index)).conversationWS[room] ?? null));
  assert(initialHostedWS[0]?.received.chat > 0 && initialHostedWS[0].sent.chat > 0
    && initialHostedWS[1]?.sent.chat > 0 && initialHostedWS[1].received.chat > 0
    && initialHostedWS[1].sent.history > 0 && initialHostedWS[1].received.history > 0,
    "Browser owner and participant exchange conversation through the domain WebSocket");

  const forgedText = "Ordinary-user fake live reply must be rejected";
  const request = await evaluate(2, `(async () => {
    const session = ${hook}.session, value = ${hook}.snapshot();
    const entry = value.state.channel.rooms.find(room => room.id === ${JSON.stringify(room)});
    if (value.sessionId === entry.delivery.hostSessionId) throw new Error('Expected ordinary participant');
    const requestId = crypto.randomUUID();
    const packet = {
      roomId: entry.id, bindingId: entry.delivery.bindingId, sender: value.sessionId,
      recipient: entry.delivery.hostSessionId, requestId,
      record: { type: 'live_message', message: { id: crypto.randomUUID(), seq: 2,
        userId: entry.creatorId, text: ${JSON.stringify(forgedText)}, time: Date.now(), attachments: [] } }
    };
    session.connection.write({ type: 'conversation', packet, requestId });
    return requestId;
  })()`);
  const rejectedReply = await until("Domain refuses the reply to its sender", async () =>
    (await sample(2)).protocol.find(event => event.direction === "received" && event.type === "reply"
      && event.request === request && event.code === "invalid_conversation_sender"), Boolean);
  assert.equal(await evaluate(1, `${hook}.snapshot().messagesByRoom[${JSON.stringify(room)}].some(message => message.text === ${JSON.stringify(forgedText)})`), false);
  await action(2, `sendMessage(${JSON.stringify(room)}, { id: crypto.randomUUID(), text: 'Chat after rejected fake reply' })`);
  await until("normal chat continues after rejecting the fake reply", () => evaluate(1,
    `${hook}.snapshot().messagesByRoom[${JSON.stringify(room)}]`), value => value?.some(message => message.text === "Chat after rejected fake reply"));

  const stored = await evaluate(1, `(async () => {
    const databases = await indexedDB.databases();
    for (const database of databases) {
      if (!database.name?.startsWith('piik.channel.rooms.')) continue;
      const db = await new Promise((resolve, reject) => { const request = indexedDB.open(database.name);
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try {
        const tx = db.transaction(['rooms','messages']);
        const policy = tx.objectStore('rooms').get(${JSON.stringify(room)});
        const messages = tx.objectStore('messages').getAll(IDBKeyRange.bound([${JSON.stringify(room)}], [${JSON.stringify(room)}, Infinity]));
        await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
        if (policy.result) return { policy: JSON.parse(policy.result.policy), messages: messages.result };
      } finally { db.close(); }
    }
    return null;
  })()`);
  assert(stored?.messages.some(message => message.text === "Confirmed on B"));
  assert.equal(stored.policy.creatorId, initial[1].self.id);
  const db = new DatabaseSync(process.env.CHANNEL_DATA_FILE, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name='message'").get().count, 0);
    const checkpoint = db.prepare("SELECT body FROM checkpoint WHERE id=1").get().body;
    assert(!checkpoint.includes(stored.policy.passwordHash), "domain must not retain Browser room password hashes");
    assert(!checkpoint.includes("Confirmed on B"), "domain must not checkpoint Browser room history");
  } finally { db.close(); }

  assert(!(await view(0)).state.channel.rooms.some(entry => entry.id === room),
    "the channel owner needs an invitation to discover this hidden private room");
  const siteOwnerSession = (await view(0)).sessionId;
  await browser(0, "open", invite);
  await until("the channel owner earns ordinary room admission by invitation", () => view(0), value =>
    value.connection === "connected" && value.sessionId === siteOwnerSession &&
    value.state.channel.rooms.some(entry => entry.id === room && entry.can.includes("read")));
  const serverPicture = await capturedScreen(0, serverRoom);
  await openListedRoom(2, "Living room");
  await action(2, `watch(${JSON.stringify(serverPicture)})`);
  await playing(2, serverPicture);
  const viewerSession = (await view(2)).sessionId;
  const sharedPair = (await view(0)).state.pairs.find(pair => pair.peerId === viewerSession).id;
  const roomPicture = await capturedScreen(2, room);
  for (const index of [0, 1]) {
    await openListedRoom(index, "Browser-owned room");
    await action(index, `watch(${JSON.stringify(roomPicture)})`);
    await playing(index, roomPicture);
  }
  assert.equal((await view(0)).state.pairs.find(pair => pair.peerId === viewerSession).id, sharedPair);
  await action(1, `joinVoice(${JSON.stringify(room)})`);
  await action(2, `joinVoice(${JSON.stringify(room)})`);
  const ownerSession = (await view(1)).sessionId;
  await audioProgressing(2, await voicePublication(2, room, ownerSession));
  const previousVoice = await voicePublication(1, room, viewerSession);
  await dropSignaling(1);
  await action(1, "reconnect()");
  await until("same Browser room owner resumes", () => view(1), value => value.connection === "connected" && value.sessionId === ownerSession &&
    value.state.publications.some(publication => publication.id === roomPicture));
  await progressing(0, roomPicture);

  await action(1, "close()");
  const paused = await until("stopped owner pauses its room", () => evaluate(2, `(() => {
    const { state, sessionId } = ${hook}.snapshot();
    const room = state.channel.rooms.find(entry => entry.id === ${JSON.stringify(room)});
    const shares = state.publications.filter(p => p.roomId === room?.id);
    const previous = ${JSON.stringify(roomPicture)};
    const tracks = window.__channelProbe.captures.flatMap(stream => stream.getTracks());
    return {
      paused: room && !room.available && room.can.includes("read") && shares.every(p => p.returning),
      retained: shares.some(p => p.kind === "screen" && p.sessionId === sessionId && p.returning
        && p.id !== previous && p.predecessor?.id === previous),
      live: tracks.filter(track => track.readyState === "live").map(track => track.kind).sort(),
    };
  })()`), value => value.paused, 25_000);
  assert(paused.retained, "the open participant keeps its own picture for readmission");
  assert.deepEqual(paused.live, ["audio", "video"]);
  assert((await sample(0)).captures.some(track => track.kind === "video" && track.state === "live"));
  assert.equal((await view(0)).state.pairs.find(pair => pair.peerId === viewerSession).id, sharedPair);
  await progressing(2, serverPicture);
  await browser(1, "open", `${origin}/`);
  await until("reopened owner restores the saved room", () => view(1), value => value.connection === "connected" &&
    value.state.channel.rooms.some(entry => entry.id === room && entry.can.includes("read") && entry.available !== false));
  await action(1, `browse(${JSON.stringify(room)})`);
  await until("reopened owner reads its own retained history", () => evaluate(1,
    `${hook}.snapshot().messagesByRoom[${JSON.stringify(room)}]`), value => value?.some(message => message.text === "Confirmed on B"));
  // Only the page that stayed open may resume, under fresh room admissions.
  const recovered = await until("the open participant re-admits picture and voice", () => view(1), value =>
    value.state.publications.some(p => p.roomId === room && p.kind === "screen" && p.predecessor?.id === roomPicture)
      && value.state.publications.some(p => p.roomId === room && p.kind === "voice" && p.id !== previousVoice));
  const live = recovered.state.publications.filter(p => p.roomId === room);
  assert.deepEqual(live.map(p => p.kind).sort(), ["screen", "voice"]);
  assert(live.every(p => p.sessionId === viewerSession && p.id !== roomPicture && p.id !== previousVoice));
  assert.deepEqual(recovered.state.voice.filter(m => m.roomId === room).map(m => m.sessionId), [viewerSession]);
  assert(!(await sample(1)).captures.some(track => track.state === "live"));
  await progressing(0, live.find(p => p.kind === "screen").id);
  await progressing(2, serverPicture);
  await openListedRoom(2, "Browser-owned room");
  await openListedRoom(0, "Browser-owned room");
  await until("the channel owner reads the reopened room", () => view(0), value =>
    value.state.channel.rooms.some(entry => entry.id === room && entry.reading));
  for (let start = 0; start < 100; start += 20) {
    await evaluate(2, `(async () => {
      for (let index = ${start}; index < ${start + 20}; index++) {
        await ${hook}.session.sendMessage(${JSON.stringify(room)}, { id: crypto.randomUUID(), text: String.fromCharCode(1).repeat(2000) });
      }
      return true;
    })()`);
  }
  // Escaped control characters make this trial reach the byte limit before the record limit.
  const historyPages = [];
  let page = [];
  while (page.length < 100) {
    await evaluate(2, 'window.__channelProbe.clearProtocol()');
    const method = page.length ? 'loadHistory' : 'loadLatestHistory';
    await action(2, `${method}(${JSON.stringify(room)})`);
    const records = (await sample(2)).protocol.filter(event => event.direction === 'received'
      && event.type === 'conversation' && event.room === room);
    const historyPage = records.findLast(event => event.result === 'history_page');
    assert(historyPage, 'a history request completes with a page');
    assert(historyPage.historyCount > 0 && historyPage.historyCount <= 50, 'a history page advances within the 50-record limit');
    assert(!historyPages.some(previous => previous.requestId === historyPage.request), 'each page has a fresh request');
    assert.equal(records.filter(event => event.request === historyPage.request).length, 1);
    assert.equal(historyPage.historyReactionCount, historyPage.historyCount, 'each history message includes its reaction snapshot');
    const current = await evaluate(2, `${hook}.snapshot().messagesByRoom[${JSON.stringify(room)}].map(message =>
      ({ seq: message.seq, characters: message.text.length }))`);
    assert.equal(current.length, page.length + historyPage.historyCount, 'each page adds distinct rows');
    if (page.length) assert(current[0].seq < page[0].seq, 'the history cursor advances to older rows');
    page = current;
    historyPages.push({ requestId: historyPage.request, messages: historyPage.historyCount, reactionSnapshots: historyPage.historyReactionCount });
  }
  assert(historyPages[0].messages < 50, 'escaped messages reach the byte limit before the record limit');
  assert.deepEqual(page.slice(-100).map(message => message.characters), Array(100).fill(2000),
    'pages retain all 100 maximum-size test messages');
  assert(page.every((message, index) => index === 0 || message.seq === page[index - 1].seq + 1),
    'history pagination preserves every confirmed sequence without gaps or duplicates');
  const hostedWS = await Promise.all([0, 1, 2].map(async index => (await sample(index)).conversationWS[room] ?? null));
  assert(hostedWS.every(counts => counts && counts.sent.chat + counts.received.chat > 0
    && counts.sent.history + counts.received.history > 0),
    "current readers retain domain-carried conversation through owner recovery and paging");
  await openListedRoom(1, "Browser-owned room");
  for (const index of [0, 1, 2]) await assertNoError(index, "normal Browser room lifecycle");
  await captureRoom(1, "browser-owned-room.png");
  await writeFile(join(output, "room-owner-result.json"), JSON.stringify({ passed: true,
    scenarios: ["private invitation initial admission", "owner IndexedDB history", "no room data in domain SQLite",
      "cross-room shared transport", "room voice", "owner signaling resume", "scoped shutdown", "retained paused directory",
      "only the still-open participant resumes picture and voice", "maximum valid history page", "participant fake reply rejected", "normal chat after rejected reply"],
    conversationTransport: { serverRoomWS: serverWS, hostedRoomWS: hostedWS, rejectedReply },
    domainMessageCopies: 0, maximumHistoryPage: { messageLimitPerPage: 50, retainedMessages: 100, charactersPerMessage: 2000,
      pages: historyPages, transport: "WebSocket records" } }, null, 2));
  console.log("Browser owns policy/history and room activities; domain only retains its directory; unrelated media survives owner shutdown");
}

async function lifecycle(roomId) {
  await action(1, `joinVoice(${JSON.stringify(roomId)}, true)`);
  assert.equal((await sample(1)).captures.filter(track => track.kind === "audio" && track.state === "live").length, 0);
  await action(1, `setMuted(${JSON.stringify(roomId)}, false)`);
  assert((await sample(1)).captures.some(track => track.kind === "audio" && track.state === "live"));
  await action(1, `leaveVoice(${JSON.stringify(roomId)})`);
  await until("leave releases microphone capture", () => sample(1), value => value.captures.every(track => track.state === "ended"));
  console.log("Listen-only takes no microphone; unmute captures; leave releases it");

  const otherScreen = await capturedScreen(2, roomId);
  await action(2, `joinVoice(${JSON.stringify(roomId)})`);
  await action(1, `joinVoice(${JSON.stringify(roomId)})`);
  await action(1, `watch(${JSON.stringify(otherScreen)})`);
  await playing(1, otherScreen);
  const offlineVoices = [await voicePublication(1, roomId, (await view(2)).sessionId)];
  await audioProgressing(1, offlineVoices[0]);
  await until("local voice is actually playing before the offline stop", () => voicePlayback(1, offlineVoices), nativeVoicePlaying);
  await voicePlayback(1, offlineVoices, true);
  const sameSession = (await view(1)).sessionId;
  await browser(1, "set", "offline", "on");
  await dropSignaling(1);
  await until("signaling is offline", () => view(1), value => value.connection === "reconnecting");
  await action(1, `unwatch(${JSON.stringify(otherScreen)})`);
  await action(1, `leaveVoice(${JSON.stringify(roomId)})`);
  await until("offline stop releases microphone and playback", async () => ({ state: await view(1),
    capture: await sample(1), audio: await voicePlayback(1, offlineVoices) }), value =>
    value.capture.captures.every(track => track.state === "ended") && voicePlayersRetired(value.audio) &&
    !value.state.state.subscriptions.includes(otherScreen) && !value.state.state.voice.some(member => member.sessionId === sameSession));
  await until("offline unwatch removes the local player", () => picture(1, otherScreen), value => value.frames === 0 && value.time === 0);
  await browser(1, "set", "offline", "off");
  await action(1, "reconnect()");
  await until("offline intent survives authoritative reconciliation", () => view(1), value => value.connection === "connected" &&
    value.sessionId === sameSession && !value.state.subscriptions.includes(otherScreen) &&
    !value.state.voice.some(member => member.sessionId === sameSession));
  assert((await sample(1)).captures.every(track => track.state === "ended"));
  console.log("Offline unwatch/leave immediately stop consumption and do not revive on resume");

  const expiringScreen = await capturedScreen(1, roomId);
  await action(0, `watch(${JSON.stringify(expiringScreen)})`);
  await playing(0, expiringScreen);
  const previousSession = (await view(1)).sessionId;
  const onlineObserver = () => evaluate(0, `window.__channelGate.snapshot().state.sessions.find(s => s.id === ${JSON.stringify(previousSession)})?.online ?? null`);
  await browser(1, "set", "offline", "on");
  await dropSignaling(1);
  await until("the channel sees the publisher disconnect", onlineObserver, online => online === false);
  const disconnectedAt = Date.now();
  // Current online peers witness this endpoint beyond the recovery window.
  await until("the publisher stays offline while the viewer witnesses it", async () => {
    const publisher = await view(1);
    assert.equal(publisher.connection, "reconnecting");
    assert.equal(publisher.sessionId, previousSession);
    assert.equal(await onlineObserver(), false);
    return Date.now() - disconnectedAt;
  }, elapsed => elapsed >= 20_000, 28_000);
  await progressing(0, expiringScreen);
  const witnessedMs = Date.now() - disconnectedAt;
  assert((await sample(1)).captures.some(track => track.kind === "video" && track.state === "live"));
  await action(1, `stopScreen(${JSON.stringify(expiringScreen)})`);
  await until("offline stop releases capture", () => sample(1), media => media.captures.every(track => track.state === "ended"));
  // Lose all media paths too, including any standby link to the room writer.
  await evaluate(1, "window.__channelProbe.peers.forEach(pc => pc.close())");
  await until("unwitnessed endpoint expires at the authority", onlineObserver, online => online === null);
  const expiredMs = Date.now() - disconnectedAt;
  assert.equal((await view(1)).connection, "reconnecting");
  assert((await sample(1)).connections.every(connection => connection === "closed"));
  await browser(1, "set", "offline", "off");
  await action(1, "reconnect()");
  await until("expiry admits a fresh endpoint without old capture", () => view(1), value => value.connection === "connected" &&
    value.sessionId !== previousSession && !value.state.publications.some(publication => publication.id === expiringScreen));
  assert((await sample(1)).captures.every(track => track.state === "ended"));
  console.log("Witnessed media survives signaling loss; offline stop and expiry do not resurrect capture");

  await browser(0, "set", "viewport", "390", "844");
  await evaluate(0, `(async () => {
    (await import('/src/client/ui/copy.ts')).setCopy({lang:'zh'});
    (await import('/src/client/ui/theme.ts')).applyTheme('light');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);
  await captureRoom(0, "lifecycle-zh-light-390.png");
  await writeFile(join(output, "lifecycle-result.json"), JSON.stringify({ passed: true,
    scenarios: ["listen-only", "unmute capture", "leave capture retirement",
      "offline unwatch/leave", "same-session intent reconciliation", "witnessed beyond 20s", "offline capture stop", "unwitnessed expiry", "new-session no resurrection"],
    witnessedMs, expiredMs, recoveryMs: Date.now() - disconnectedAt }, null, 2));
}

async function identityControls(serverRoom) {
  const png = join(temporary, "picture.png"), invalid = join(temporary, "notes.txt");
  const data = await evaluate(0, `(() => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d'); context.fillStyle = '#ef9463'; context.fillRect(0,0,256,256);
    context.fillStyle = '#fff4d6'; context.beginPath(); context.arc(128,128,84,0,Math.PI*2); context.fill();
    context.fillStyle = '#35322f'; context.fillRect(88,100,18,30); context.fillRect(150,100,18,30);
    context.fillRect(106,162,44,10); return canvas.toDataURL('image/png');
  })()`);
  await writeFile(png, Buffer.from(data.split(',')[1], "base64"));
  await writeFile(invalid, "This is not a picture.");
  const openAppearance = async () => {
    await browser(0, "click", ".c3-identity-appearance > summary");
    await until("appearance controls finish expanding", () => evaluate(0, `(() => {
      const picker = document.querySelector('.c3-identity-appearance[open] > .c3-identity-picker');
      return picker && picker.getBoundingClientRect().bottom <= picker.parentElement.getBoundingClientRect().bottom;
    })()`), Boolean);
  };
  const openSite = async () => {
    await showRoomList(0);
    await browser(0, "click", ".c3-site-name-action");
    await browser(0, "find", "role", "menuitem", "click", "--name", "Channel settings", "--exact");
    await browser(0, "wait", "dialog.c3-settings-dialog:is([open], :popover-open) form.c3-settings-panels");
    await openAppearance();
  };
  const upload = async path => {
    await browser(0, "upload", '.c3-identity-picker input[type="file"], .c3-identity-crop input[type="file"]', path);
    if (path === png) await browser(0, "find", "role", "button", "click", "--name", "Apply crop", "--exact");
  };
  const preview = () => until("chosen identity decodes", () => evaluate(0,
    "!!document.querySelector('.c3-identity-upload img')?.naturalWidth"), Boolean);
  await openSite(); await upload(invalid);
  await until("invalid picture leaves an actionable error", () => evaluate(0,
    "document.querySelector('.c3-settings-error')?.textContent"), value => value?.includes("Try another"));
  await upload(png); await preview();
  await browser(0, "find", "role", "button", "click", "--name", "Cancel", "--exact");
  assert.equal((await view(0)).state.channel.icon, "couch", "cancel never writes the draft image");
  await openSite();
  assert.equal(await evaluate(0, "!!document.querySelector('.c3-identity-upload img')"), false);
  await upload(png); await preview();
  await submitSettings(0);
  const domainIcon = await until("domain image reaches the other user", () => evaluate(1,
    `${hook}.snapshot().state.channel.icon`), value => value.startsWith("data:image/"));
  await showRoomList(1);
  await until("site header renders the saved image", () => evaluate(1,
    "[...document.querySelectorAll('.c3-site-name img')].some(image => image.naturalWidth > 0)"), Boolean);

  const native = (await view(0)).state.channel.rooms.find(room => room.id === serverRoom);
  await browser(0, "click", `#c3-room-list .c3-room-link[aria-label=${JSON.stringify(native.name)}]`);
  await action(1, `browse(${JSON.stringify(serverRoom)})`);
  await roomSettings(0, serverRoom);
  await openAppearance();
  await upload(png); await preview();
  await submitSettings(0);
  await until("Native room projects its saved image", () => view(1), value =>
    value.state.channel.rooms.find(room => room.id === serverRoom)?.picture?.startsWith("data:image/"));
  await browser(0, "click", ".c3-site-name-action");
  await browser(0, "find", "role", "menuitem", "click", "--name", "Rooms", "--exact");
  await until("overview releases the room image", () => view(0), state =>
    state.state.channel.rooms.some(room => room.id === serverRoom && !room.reading && !room.picture));
  await roomSettings(0, serverRoom);
  await openAppearance();
  assert.equal((await view(0)).state.channel.rooms.find(room => room.id === serverRoom).reading, false,
    "inspecting room settings from the overview does not join the room");
  await browser(0, "click", '.c3-identity-appearance[open] button[aria-label="Open room to see its picture"]');
  await until("opening the room closes the overview editor", () => evaluate(0,
    "!!document.querySelector('dialog.c3-settings-dialog:is([open], :popover-open)')"), open => !open);
  await roomSettings(0, serverRoom);
  await openAppearance();
  await preview();
  await browser(0, "click", '.c3-identity-appearance[open] button[aria-label="Remove"]');
  await browser(0, "click", '.c3-identity-options button[aria-label="Star"]');
  await submitSettings(0);
  await until("preset replaces Native room image", () => view(1), value => value.state.channel.rooms.find(room => room.id === serverRoom)?.icon === "star");

  await newRoomForm(0, "Identity room");
  await openAppearance();
  await upload(png); await preview();
  await submitSettings(0);
  const created = await until("Browser room is created with its image", () => view(0), value =>
    value.state.channel.rooms.some(room => room.name === "Identity room" && room.picture?.startsWith("data:image/")));
  const room = created.state.channel.rooms.find(room => room.name === "Identity room");
  await browser(0, "reload");
  await until("Browser reload restores hosting and both identities", () => view(0), value =>
    value.connection === "connected" && value.state.channel.icon === domainIcon &&
    value.state.channel.rooms.some(item => item.id === room.id && item.available));
  await action(1, `browse(${JSON.stringify(room.id)})`);
  await until("a reader sees the saved room picture", () => view(1), value =>
    value.state.channel.rooms.some(item => item.id === room.id && item.picture === room.picture));
  await openListedRoom(0, "Identity room");
  await until("the selected room shows its saved picture", () => evaluate(0,
    "!!document.querySelector('.c3-room-link[aria-current=page] img')?.naturalWidth"), Boolean);
  await roomSettings(0, room.id);
  await openAppearance();
  await preview();
  await browser(0, "scrollintoview", ".c3-room-form .c3-identity-upload");
  await browser(0, "screenshot", join(output, "identity-desktop.png"));
  await browser(0, "press", "Escape");
  await browser(0, "set", "viewport", "390", "844");
  for (const [lang, theme] of [["en", "light"], ["zh", "dark"], ["en", "dark"]]) {
    await evaluate(0, `(async () => {
      (await import('/src/client/ui/copy.ts')).setCopy({lang:${JSON.stringify(lang)}});
      (await import('/src/client/ui/theme.ts')).applyTheme(${JSON.stringify(theme)});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); return true;
    })()`);
    await roomSettings(0, room.id);
    await openAppearance();
    await preview();
    const bounds = await evaluate(0, `(() => { const form = document.querySelector('.c3-room-form').getBoundingClientRect();
      return {left:form.left, right:form.right, width:innerWidth, scroll:document.documentElement.scrollWidth}; })()`);
    assert(bounds.left >= 0 && bounds.right <= bounds.width && bounds.scroll <= bounds.width, JSON.stringify(bounds));
    await browser(0, "screenshot", join(output, `identity-${lang}-${theme}.png`));
    await browser(0, "press", "Escape");
  }
  await evaluate(0, `(async () => { (await import('/src/client/ui/copy.ts')).setCopy({lang:'en'}); return true; })()`);
  await roomSettings(0, room.id);
  await openAppearance();
  await browser(0, "click", '.c3-identity-appearance[open] button[aria-label="Remove"]');
  await submitSettings(0);
  await until("removing the image reveals the preset", () => view(1), value =>
    value.state.channel.rooms.some(item => item.id === room.id && item.reading && !item.picture && item.icon === "couch"));
  for (const index of active) await assertNoError(index, "identity image editing");
  await writeFile(join(output, "identity-result.json"), JSON.stringify({ passed: true, domain: true, nativeRoom: true,
    browserRoom: true, reload: true, cancel: true, invalidImage: true, presetReplacement: true, narrowThemesAndLanguages: true }, null, 2));
}

async function roomBackupControls() {
  const index = 1, name = "Browser backup room", first = "Room backup A", newer = "Room backup B";
  const admitted = await view(index);
  assert.notEqual(admitted.self.id, admitted.state.channel.ownerId, "backup uses an ordinary member");
  assert.equal(await evaluate(index, `${hook}.snapshot().appConnected`), false);
  assert.equal(await evaluate(index, "typeof window.__channelProbe"), "undefined", "no media fixture is installed");
  const copy = key => evaluate(index, `(async () => (await import('/src/client/ui/copy.ts')).say(${JSON.stringify(key)}))()`);
  const personalSettings = await copy("personal.settings");
  await browser(index, "find", "role", "button", "click", "--name", personalSettings, "--exact");
  await browser(index, "click", 'dialog.c3-settings-dialog:is([open], :popover-open) button[data-section="interface"]');
  await browser(index, "click", 'dialog.c3-settings-dialog:is([open], :popover-open) .lr-lang button[aria-label="English"]');
  await until("English is active", () => evaluate(index, "document.documentElement.lang"), lang => lang.startsWith("en"));
  await browser(index, "click", "dialog.c3-settings-dialog:is([open], :popover-open) .c3-settings-close button");
  const waitClosed = () => until("settings close", () => evaluate(index, "!document.querySelector('dialog:is([open], :popover-open)')"), Boolean);
  await waitClosed();
  await browser(index, "click", '.c3-layout-option[aria-labelledby$="-full"]');
  await newRoomForm(index, name);
  await submitSettings(index);
  const created = await until("member creates its Browser room", () => view(index), value =>
    value.state.channel.rooms.some(room => room.name === name && room.available && room.delivery?.hostSessionId === value.sessionId));
  const roomId = created.state.channel.rooms.find(room => room.name === name).id;
  const current = () => evaluate(index, `(() => {
    const value = ${hook}.snapshot(), room = value.state.channel.rooms.find(room => room.id === ${JSON.stringify(roomId)});
    return { sessionId: value.sessionId, userId: value.self.id, domainId: value.state.channel.id, room,
      messages: value.messagesByRoom[${JSON.stringify(roomId)}] ?? [], history: value.historyByRoom[${JSON.stringify(roomId)}],
      pending: [...value.pending], error: value.error, text: document.querySelector('.c3-message-log')?.textContent };
  })()`);
  const send = async text => {
    await browser(index, "fill", ".c3-composer textarea", text);
    await browser(index, "click", ".c3-composer button[type=submit]");
  };
  const settings = () => roomSettings(index, roomId);
  await send(first);
  const before = await until("A is authoritative and visible", current, value => value.messages.length === 1 && value.messages[0].text === first && value.text.includes(first));
  await settings();
  const archive = join(output, `piik-room-backup-${name}.zip`);
  await rm(archive, { force: true });
  await browser(index, "click", '.c3-backup-actions button[aria-label="Export room backup"]');
  const bytes = await until("normal export finishes its Browser download", () => readFile(archive).catch(() => undefined), value => value?.length > 0);
  assert.equal(bytes.subarray(0, 2).toString(), "PK", "normal export downloads a ZIP");
  await browser(index, "press", "Escape");
  await waitClosed();
  await send(newer);
  const changed = await until("B is visible in the newer reading", current, value => value.messages.length === 2 && value.messages[1].text === newer && value.text.includes(newer));
  await settings();
  await browser(index, "click", '.c3-backup-actions button[aria-label="Restore room backup"]');
  await browser(index, "upload", '.c3-backup-controls input[type="file"]', archive);
  const warning = ".c3-backup-confirm > p:last-of-type";
  await browser(index, "wait", warning);
  assert.equal((await browser(index, "get", "text", warning)).text, await copy("channel.backupControls.confirmRoomReplace"));
  await browser(index, "screenshot", join(output, "room-backup-confirm.png"));
  await browser(index, "click", '.c3-backup-confirm button[aria-label="Restore room backup"]');
  const readingReady = value => value.messages.length === 1 && value.messages[0].text === first
    && value.history?.atLatest && !value.pending.includes(`history:${roomId}`) && !value.pending.includes("room-backup")
    && value.text.includes(first) && !value.text.includes(newer);
  const restored = await until("fresh authority replaces B with the archived A reading", current, value =>
    value.room?.delivery && value.room.delivery.bindingId !== changed.room.delivery.bindingId
    && value.room.delivery.hostSessionId === changed.room.delivery.hostSessionId && readingReady(value));
  assert.equal(restored.sessionId, changed.sessionId);
  assert.equal(restored.messages[0].id, before.messages[0].id);
  assert.equal(await evaluate(index, "document.querySelectorAll('dialog.c3-settings-dialog:is([open], :popover-open)').length"), 1);
  const status = 'dialog.c3-settings-dialog:is([open], :popover-open) section[aria-labelledby$="-data"] .c3-backup-controls [role="status"]';
  await browser(index, "wait", status);
  await browser(index, "scrollintoview", status);
  assert.equal((await browser(index, "get", "text", status)).text, await copy("channel.backupControls.roomRestored"));
  assert.deepEqual((await browser(index, "console")).messages.filter(message => message.type === "error"), []);
  await browser(index, "screenshot", join(output, "room-backup-restored.png"));
  await browser(index, "reload");
  await until("ordinary member reconnects after reload", () => view(index), value => value.connection === "connected"
    && value.state.channel.rooms.some(room => room.id === roomId && room.available));
  await openListedRoom(index, name);
  const reloaded = await until("real IndexedDB reopens the restored A history", current, readingReady);
  assert.equal(reloaded.userId, before.userId); assert.equal(reloaded.domainId, before.domainId);
  assert.equal(reloaded.room.delivery.hostSessionId, reloaded.sessionId);
  assert.equal(reloaded.messages[0].id, before.messages[0].id);
  assert.equal(reloaded.error, null);
  assert.deepEqual((await browser(index, "errors")).errors, []);
  await writeFile(join(output, "room-backup-result.json"), JSON.stringify({ passed: true, ordinaryMember: true,
    mediaFixture: false, sessionMutations: false, indexedDbWritesByTest: false,
    archive: { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    before, changed, restored, reloaded }, null, 2));
}

async function countedRoomReactions(roomId) {
  const room = (await view(0)).state.channel.rooms.find(room => room.id === roomId);
  const message = await until("both readers receive the message reaction target", () => evaluate(1,
    `${hook}.snapshot().messagesByRoom[${JSON.stringify(roomId)}]?.[0]`), Boolean);
  const messageSelector = `[data-message-id=${JSON.stringify(message.id)}]`;
  const messageCount = index => evaluate(index,
    `${hook}.snapshot().messagesByRoom[${JSON.stringify(roomId)}]?.find(message => message.id === ${JSON.stringify(message.id)})?.reactions?.counts.tomato ?? 0`);
  for (let count = 1; count <= 2; count++) {
    await until("the shared room reaction cooldown permits another confirmed click", () => evaluate(1,
      `${hook}.snapshot().interactionsByRoom.get(${JSON.stringify(roomId)})?.getSnapshot().coolingDown === false`), Boolean);
    // Choosing a reaction leaves the pointer outside the message after its menu closes.
    await browser(1, "hover", messageSelector);
    await browser(1, "click", `${messageSelector} .c3-add-reaction`);
    await browser(1, "click", '.c3-message-reaction-menu:popover-open button[aria-label="Toss tomato"]');
    await until("both readers receive the confirmed message count", () => Promise.all([0, 1].map(messageCount)),
      values => values.every(value => value === count));
    assert.equal(await evaluate(1, "!!document.querySelector('.c3-message-reaction-menu:popover-open')"), false);
  }
  assert.equal(await evaluate(1, `document.querySelector(${JSON.stringify(messageSelector)})?.querySelectorAll('.c3-message-reaction[aria-pressed]').length`), 0,
    "counted reactions are actions, not selected toggles");
  const publication = await capturedScreen(0, roomId);
  try {
    await browser(1, "click", `.c3-monitor-offer[data-source-id=${JSON.stringify(publication)}] button[aria-label="Watch"]`);
    await playing(1, publication);
    await browser(1, "click", `article[data-source-id=${JSON.stringify(publication)}] .c3-add-reaction`);
    await until("source reaction uses the same available cooldown", () => evaluate(1,
      `${hook}.snapshot().interactionsByRoom.get(${JSON.stringify(roomId)})?.getSnapshot().coolingDown === false`), Boolean);
    await browser(1, "click", '.c3-message-reaction-menu:popover-open button[aria-label="Toss poop"]');
    const sourceCount = index => evaluate(index, `${hook}.snapshot().sourceReactions.get(${JSON.stringify(`screen:${publication}`)})?.counts.poop ?? 0`);
    await until("owner and Viewer receive the same confirmed publication count", () => Promise.all([0, 1].map(sourceCount)),
      values => values.every(value => value === 1));
    await browser(1, "reload");
    await until("the ordinary member reconnects with the current room", () => view(1), value => value.connection === "connected"
      && value.state.channel.rooms.some(value => value.id === roomId && value.can.includes("read") && value.available));
    await showRoomList(1);
    await browser(1, "click", `.c3-room-link[aria-label=${JSON.stringify(room.name)}]`);
    await until("history and live-source snapshots restore their counts", async () => ({ message: await messageCount(1), source: await sourceCount(1),
      ready: await evaluate(1, `${hook}.snapshot().interactionsByRoom.get(${JSON.stringify(roomId)})?.getSnapshot().ready`) }),
      value => value.message === 2 && value.source === 1 && value.ready);
    assert.equal(await evaluate(1, "document.querySelectorAll('.lr-reaction-content').length"), 0,
      "history and readiness snapshots do not replay live reaction effects");
    await writeFile(join(output, "counted-room-reactions.json"), JSON.stringify({ passed: true, messageCount: 2, sourceCount: 1,
      confirmedAcrossReaders: true, ordinaryMemberReload: true, snapshotAnimationReplayed: false }, null, 2));
  } finally { await action(0, `stopScreen(${JSON.stringify(publication)})`); }
  console.log("Message and publication reactions count confirmed clicks across readers; reload restores counts without replay");
}

async function profileControls(roomId, messageId) {
  const member = (await view(1)).self, owner = (await view(0)).self;
  const name = "Profile member";
  const memberProfile = index => evaluate(index,
    `${hook}.snapshot().profiles.get(${JSON.stringify(member.id)})`);
  const messageAvatar = () => evaluate(0, `(() => {
    const row = document.querySelector('[data-message-id=' + CSS.escape(${JSON.stringify(messageId)}) + ']');
    const image = row?.querySelector(':scope > .c3-message-avatar image, :scope > .lr-person image');
    return { name: row?.querySelector('.c3-message-meta strong')?.textContent, avatar: image?.getAttribute('href') ?? null };
  })()`);
  const uploadAvatar = async expected => {
    await browser(1, "upload", 'dialog.c3-settings-dialog:is([open], :popover-open) input[type="file"]', resolve("public/favicon.png"));
    await browser(1, "find", "role", "button", "click", "--name", "Apply crop", "--exact");
    return until(expected ? "the same avatar is prepared again" : "the selected profile image finishes normal preparation", () => evaluate(1,
      "(() => { const img = document.querySelector('dialog.c3-settings-dialog:is([open], :popover-open) .c3-profile-picture img'); return img?.naturalWidth && img.src; })()"),
      value => expected ? value === expected : value && value.startsWith("data:image/"));
  };
  const openProfile = async () => {
    await showRoomList(1);
    await browser(1, "click", ".c3-profile-name");
    await browser(1, "wait", "dialog.c3-settings-dialog:is([open], :popover-open) .c3-profile-picture");
  };
  const reenter = async () => {
    await until("member reconnects with the saved private-room grant", () => view(1), value => value.connection === "connected"
      && value.self.id === member.id && value.state.channel.rooms.some(room => room.id === roomId && room.can.includes("read") && room.available));
    const room = (await view(1)).state.channel.rooms.find(room => room.id === roomId);
    await showRoomList(1);
    await browser(1, "click", `.c3-room-link[aria-label=${JSON.stringify(room.name)}]`);
  };
  await openProfile();
  const avatar = await uploadAvatar();
  await browser(1, "fill", 'dialog.c3-settings-dialog:is([open], :popover-open) input[autocomplete="nickname"]', name);
  await browser(1, "click", 'dialog.c3-settings-dialog:is([open], :popover-open) button[type="submit"]');
  await until("saved profile reaches both readers and the retained message author", async () => ({
    profiles: await Promise.all([0, 1].map(memberProfile)), message: await messageAvatar(),
  }), value => value.profiles.every(user => user?.name === name && user.avatar === avatar)
    && value.message.name === name && value.message.avatar === avatar);
  await browser(0, "screenshot", join(output, "member-profile-message.png"));
  await browser(1, "reload");
  await reenter();
  assert.deepEqual((({ id, name, avatar }) => ({ id, name, avatar }))((await view(1)).self), { id: member.id, name, avatar },
    "ordinary reload restores the saved name and avatar");
  await browser(1, "open", "about:blank");
  await until("offline author retains the image on confirmed history", async () => ({
    sessions: await evaluate(0, `${hook}.snapshot().state.sessions`), profile: await memberProfile(0), message: await messageAvatar(),
  }), value => !value.sessions.some(session => session.userId === member.id && session.online)
      && value.profile?.name === name && value.profile.avatar === avatar
      && value.message.name === name && value.message.avatar === avatar);
  await browser(1, "open", `${origin}/#room=${encodeURIComponent(roomId)}`);
  await reenter();
  if (await evaluate(0, "!!document.querySelector('#c3-companion-trigger[aria-expanded=false]')"))
    await browser(0, "click", "#c3-companion-trigger");
  await browser(0, "click", "#c3-people-tab");
  const memberRow = `[data-user-id=${JSON.stringify(member.id)}]`;
  const openAvatar = async () => {
    const card = `.c3-member-card:popover-open ${memberRow}`;
    if (!await evaluate(0, `!!document.querySelector(${JSON.stringify(card)})`))
      await browser(0, "click", `#c3-people [aria-label="This room"] ${memberRow} .c3-member-trigger`);
    await browser(0, "click", `${card} .c3-avatar-preview`);
    await browser(0, "wait", ".c3-image-dialog[open]");
  };
  await openAvatar();
  await openProfile();
  await browser(1, "find", "role", "button", "click", "--name", "Remove", "--exact");
  await browser(1, "click", 'dialog.c3-settings-dialog:is([open], :popover-open) button[type="submit"]');
  await until("removing a profile image updates the other reader without changing its own identity", async () => ({
    profiles: await Promise.all([0, 1].map(memberProfile)), message: await messageAvatar(), owner: (await view(0)).self,
  }), value => value.profiles.every(user => user?.name === name && user.avatar === null)
    && value.message.name === name && value.message.avatar === null
    && value.owner.id === owner.id && value.owner.name === owner.name && value.owner.avatar === owner.avatar);
  await until("removing the viewed avatar retires its preview", () => evaluate(0,
    "document.querySelectorAll('.c3-image-dialog[open]').length"), count => count === 0);
  await openProfile();
  await uploadAvatar(avatar);
  await browser(1, "click", 'dialog.c3-settings-dialog:is([open], :popover-open) button[type="submit"]');
  await until("the restored avatar reaches both readers", () => Promise.all([0, 1].map(memberProfile)),
    values => values.every(user => user?.avatar === avatar));
  assert.equal(await evaluate(0, "document.querySelectorAll('.c3-image-dialog[open]').length"), 0,
    "restoring an avatar does not restore an old preview intent");
  await openAvatar();
  await browser(0, "press", "Escape");
  await until("the explicitly reopened preview closes normally", () => evaluate(0,
    "document.querySelectorAll('.c3-image-dialog[open]').length"), count => count === 0);
  await writeFile(join(output, "member-profile-result.json"), JSON.stringify({ passed: true, userId: member.id,
    messageId, name, avatarSha256: createHash("sha256").update(avatar).digest("hex"),
    realImagePreparation: true, bothReaders: true, reload: true, offlineAuthor: true, removal: true,
    removedPreviewRetired: true, explicitPreviewReopen: true, ownerUnchanged: true }, null, 2));
  console.log("Profile UI saves name and avatar across readers/reload, retains the offline author and removes the image live");
}

async function roomsAndFiles() {
  for (const index of [0, 1]) {
    await browser(index, "click", '.c3-layout-option[aria-labelledby$="-full"]');
    await showRoomList(index);
  }
  await newRoomForm(0, "Movie night");
  await browser(0, "check", ".c3-room-form input[value=private]");
  await browser(0, "fill", ".c3-room-form input[type=password]", "movie-night-test");
  await submitSettings(0);
  const created = await until("new private room is selected", () => view(0), value => value.state.channel.rooms.some(room => room.name === "Movie night"));
  const room = created.state.channel.rooms.find(room => room.name === "Movie night");
  await browser(0, "wait", ".c3-room-invitation:popover-open");
  await browser(0, "press", "Escape");
  await openListedRoom(1, "Movie night");
  await until("unadmitted user sees password entry", () => evaluate(1, "!!document.querySelector('.c3-locked-room input')"), Boolean);
  assert.equal(await evaluate(1, "[...document.querySelectorAll('.c3-composer')].some(form => !form.closest('[hidden]') && !form.querySelector('textarea').disabled)"), false);
  await browser(1, "fill", ".c3-locked-room input", "movie-night-test");
  await browser(1, "click", ".c3-locked-room button[type=submit]");
  const author = await until("the member can read and type in the private room", () => evaluate(1, `(() => {
    const snapshot = ${hook}.snapshot();
    const target = snapshot.state?.channel.rooms.find(entry => entry.id === ${JSON.stringify(room.id)});
    const field = document.querySelector('.c3-composer textarea');
    return target?.available && target.reading && target.can.includes("read")
      && document.querySelector('#c3-room-list .c3-room-link[aria-current=page]')?.getAttribute('aria-label') === target.name
      && field?.checkVisibility() && !field.closest('[inert]') && !field.disabled && !field.readOnly && snapshot.self?.id;
  })()`), Boolean);
  const caption = "Hello from the private room";
  const draftText = () => evaluate(1, "document.querySelector('.c3-composer textarea').value");
  await browser(1, "fill", ".c3-composer textarea", caption);
  assert.equal(await draftText(), caption, "the member entered the message before choosing files");
  assert.equal(await evaluate(1, "!!document.querySelector('.c3-composer input[type=file]')"), true,
    "Browser rooms use their real peer endpoint for files");
  const png = join(temporary, "picture.png"), text = join(temporary, "notes.txt");
  await writeFile(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1XcAAAAASUVORK5CYII=", "base64"));
  const original = Buffer.alloc(16 * 1024 * 1024 + 1, "A file shared through the actual composer.\n");
  await writeFile(text, original);
  await browser(1, "upload", '.c3-composer input[type="file"]', png, text);
  await until("two draft files", () => evaluate(1, "document.querySelectorAll('.c3-draft-files > div').length"), count => count === 2);
  assert.equal(await draftText(), caption, "choosing both files preserves the message");
  await browser(1, "click", ".c3-composer button[type=submit]");
  const firstMessage = index => evaluate(index, `(() => {
    const message = ${hook}.snapshot().messagesByRoom[${JSON.stringify(room.id)}]?.[0];
    return message && { id: message.id, userId: message.userId, text: message.text, files: message.attachments.map(file => file.name).sort() };
  })()`);
  const [authored, sent] = await until("both readers receive the first confirmed message",
    () => Promise.all([0, 1].map(firstMessage)), messages => messages.every(Boolean));
  assert.equal(authored.userId, author);
  assert.equal(authored.text, caption);
  assert.deepEqual(authored.files, ["notes.txt", "picture.png"]);
  assert.deepEqual(sent, authored);
  await until("the confirmed message shows both attachments and decodes the PNG", () => evaluate(0, `(() => {
    const row = document.querySelector('[data-message-id=' + CSS.escape(${JSON.stringify(authored.id)}) + ']');
    const image = row?.querySelector('.c3-attachment img');
    return image?.alt === 'picture.png' && image.complete && image.naturalWidth > 0 && row.textContent.includes('notes.txt');
  })()`), Boolean);
  await browser(0, "find", "role", "button", "click", "--name", "Download, notes.txt", "--exact");
  const downloaded = await until("receiver saves notes.txt", () => readFile(join(temporary, "downloads", "notes.txt")).catch(() => undefined), Boolean);
  assert.deepEqual(downloaded, original);
  await until("receiver releases the completed transfer sink", () => evaluate(0,
    `${hook}.session.attachments.sinks.size`), count => count === 0);
  const cachedDigest = await evaluate(0, `(async () => {
    const retained = await ${hook}.session.attachments.store.list([${JSON.stringify(room.id)}]);
    const notes = retained.find(entry => entry.attachment.name === 'notes.txt');
    const digest = await crypto.subtle.digest('SHA-256', await notes.file.arrayBuffer());
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  })()`);
  const expectedDigest = createHash("sha256").update(original).digest("hex");
  assert.equal(cachedDigest, expectedDigest, "IndexedDB retains readable bytes after OPFS cleanup");
  await writeFile(join(output, "peer-room-file-result.json"), JSON.stringify({
    bytes: downloaded.length, sha256: expectedDigest, cachedDigest,
  }, null, 2));
  await until("completed transfer retires file activity", () => view(0),
    value => value.state.channel.rooms.find(entry => entry.id === room.id)?.fileActivity.length === 0);
  for (const index of [0, 1]) await assertNoError(index, "normal room entry, chat and file flow");
  await countedRoomReactions(room.id);
  assert.deepEqual(await Promise.all([0, 1].map(firstMessage)), [authored, authored],
    "reactions and member reload preserve the same message, author, text and files");
  await profileControls(room.id, authored.id);
  await captureRoom(0, "peer-room-files-desktop.png");
  for (const index of [0, 1]) await browser(index, "click", '.c3-room-link[aria-label="Living room"]');
  assert.equal(await evaluate(1, "!!document.querySelector('.c3-composer input[type=file]')"), true,
    "the Server room's real peer endpoint supports the same file delivery");
  console.log("Private Browser room owns chat and sends file bytes over its actual peer path");

  const historyWindow = created.state.channel.historyWindow;
  const pageSize = await evaluate(0, `(async () => {
    const { history_page_size } = await import('/crates/browser/pkg/piik_browser.js');
    return history_page_size();
  })()`);
  // The bulk insert bypasses live delivery. Both readers must leave before it starts.
  await until("both readers have left the private room before history seeding", () => Promise.all([0, 1].map(view)), values =>
    values.every(value => value.state.channel.rooms.some(entry => entry.id === room.id && entry.reading === false)));
  await evaluate(0, `(async () => {
    const { prepare_confirmation, message_retry_key } = await import('/crates/browser/pkg/piik_browser.js');
    const host = ${hook}.session.hosting.host(${JSON.stringify(room.id)});
    const tx = host.db.transaction('messages', 'readwrite');
    const messages = tx.objectStore('messages');
    const first = messages.get([${JSON.stringify(room.id)}, 1]);
    first.onsuccess = () => {
      const { roomId, userId, time } = first.result;
      for (let seq = 2; seq <= ${historyWindow}; seq++) {
        const nonce = 'history-fixture-' + seq;
        const draft = { userId, time, nonce, text: 'history-' + seq, attachments: [] };
        const { message } = JSON.parse(prepare_confirmation(JSON.stringify(draft), JSON.stringify({ type: 'new', lastSeq: seq - 1 })));
        messages.add({ ...message, roomId, nonce, retryKey: message_retry_key(userId, nonce) });
      }
    };
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    return true;
  })()`);
  await browser(1, "click", '.c3-room-link[aria-label="Movie night"]');
  await action(1, `sendMessage(${JSON.stringify(room.id)}, { id: crypto.randomUUID(), text: 'History preparation complete' })`);
  const latestSeq = historyWindow + 1;
  await browser(0, "click", '.c3-room-link[aria-label="Movie night"]');
  // The latest range stays live when this view scrolls back. Check the rows the reader actually sees.
  const shownSequences = () => evaluate(0,
    `Array.from(document.querySelectorAll('.c3-message-log [data-message-seq]'), row => Number(row.dataset.messageSeq))`);
  await until("returning loads the latest contiguous history page", shownSequences,
    seqs => seqs?.length === pageSize && seqs[0] === latestSeq - pageSize + 1 && seqs.at(-1) === latestSeq);
  let firstSeq = latestSeq - pageSize + 1, loaded = pageSize;
  while (firstSeq > 1) {
    const olderCount = Math.min(pageSize, firstSeq - 1);
    // Scrolling the earlier row into view starts its read. The last page removes the row.
    const anchor = await evaluate(0, `(() => {
      const log = document.querySelector('.c3-message-log');
      log.scrollTop = 0;
      const message = log.querySelector('[data-message-id]');
      return { id: message.dataset.messageId, offset: message.getBoundingClientRect().top - log.getBoundingClientRect().top };
    })()`);
    const trimsLatest = loaded + olderCount > historyWindow;
    firstSeq -= olderCount;
    loaded = Math.min(historyWindow, loaded + olderCount);
    await until("older page advances the reading window", shownSequences,
      seqs => seqs?.length === loaded && seqs[0] === firstSeq && seqs.every((seq, index) => seq === firstSeq + index));
    if (trimsLatest) {
      await until("full-window pagination preserves the visible message", () => evaluate(0, `(() => {
        const log = document.querySelector('.c3-message-log');
        const message = [...log.querySelectorAll('[data-message-id]')].find(element => element.dataset.messageId === ${JSON.stringify(anchor.id)});
        return message.getBoundingClientRect().top - log.getBoundingClientRect().top;
      })()`), offset => Math.abs(offset - anchor.offset) <= 2);
    }
  }
  const historyState = () => evaluate(0, `(() => {
    const value = ${hook}.snapshot(), id = ${JSON.stringify(room.id)}, history = value.historyByRoom[id];
    const places = [...(history.places?.values() ?? [])];
    return { newest: value.messagesByRoom[id].at(-1)?.seq, latest: history.atLatest,
      older: places.map(({ messages, history }) => [messages[0]?.seq, messages.length, history.atLatest]) };
  })()`);
  assert.deepEqual(await historyState(), { newest: latestSeq, latest: true, older: [[1, historyWindow, false]] });
  await until("reaching the first message removes the earlier row", () => evaluate(0,
    "document.querySelector('.c3-message-log [data-message-seq]')?.dataset.messageSeq === '1' && !document.querySelector('.c3-message-log .c3-history-more')"),
    Boolean);
  await captureRoom(0, "room-history-desktop.png");
  await browser(0, "set", "viewport", "390", "844");
  await captureRoom(0, "room-history-mobile.png");
  await browser(0, "set", "viewport", "1280", "900");
  await action(1, `sendMessage(${JSON.stringify(room.id)}, { id: crypto.randomUUID(), text: 'Latest response' })`);
  await until("live message advances the latest range without moving the reader", historyState, state => state.newest === latestSeq + 1);
  assert.deepEqual(await shownSequences(), Array.from({ length: historyWindow }, (_, i) => i + 1));
  await browser(0, "find", "role", "button", "click", "--name", "Latest messages", "--exact");
  await until("reader can return to current conversation", () => evaluate(0,
    `document.querySelector('.c3-message-log [data-message-seq="${latestSeq + 1}"]')?.textContent`), text => text?.includes("Latest response"));
  assert.deepEqual(await historyState(), { newest: latestSeq + 1, latest: true, older: [] });
  console.log("Room history retains old messages, advances a bounded reading window and returns to latest without live interruptions");

  const readPosition = () => evaluate(0, `${hook}.snapshot().readByRoom[${JSON.stringify(room.id)}]`);
  const readBeforeSettings = await until("visible latest message is read", readPosition, seq => seq === latestSeq + 1);
  await roomSettings(0, room.id);
  await action(1, `sendMessage(${JSON.stringify(room.id)}, { id: crypto.randomUUID(), text: 'Message while room settings are open' })`);
  await until("new message reaches the log behind the modal", () => evaluate(0,
    "document.querySelector('.c3-message-log [data-message-seq]:last-child')?.dataset.messageSeq"),
    seq => Number(seq) === readBeforeSettings + 1);
  await evaluate(0, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  assert.equal(await readPosition(), readBeforeSettings, "room settings keep the new message unread");
  await browser(0, "find", "label", "Hide from people without access", "check");
  await submitSettings(0);
  await until("returning to visible chat reads the new message", readPosition, seq => seq === readBeforeSettings + 1);
  await until("unadmitted user loses hidden directory entry", () => view(2), value => !value.state.channel.rooms.some(value => value.id === room.id));
  await roomInvitation(0, room.id);
  const invitationState = await until("room invitation controls finish loading", () => evaluate(0, `(() => {
    const panel = document.querySelector('.c3-room-invitation:popover-open');
    const generate = panel?.querySelector('.c3-invitation-link button[aria-label="Copy invitation"]');
    return { url: panel?.querySelector('.c3-invitation-link input')?.value,
      canGenerate: !!generate?.checkVisibility() && !generate.disabled && generate.getAttribute('aria-disabled') !== 'true' };
  })()`), value => value.url || value.canGenerate);
  if (!invitationState.url) {
    await browser(0, "find", "role", "button", "click", "--name", "Copy invitation", "--exact");
  }
  const previousInvite = await until("current room invitation is loaded", () => evaluate(0,
    "document.querySelector('.c3-room-invitation:popover-open .c3-invitation-link input')?.value"), Boolean);
  await browser(0, "click", ".c3-room-invitation:popover-open .c3-invitation-link .c3-inline-confirm button");
  await browser(0, "find", "role", "button", "click", "--name", "Confirm reset", "--exact");
  const invite = await until("replacement room invitation is ready", () => evaluate(0,
    "document.querySelector('.c3-room-invitation:popover-open .c3-invitation-link input')?.value"), value => !!value && value !== previousInvite);
  await browser(0, "click", ".c3-room-invitation:popover-open .c3-invitation-more > summary");
  await until("the replacement invitation has its actual QR image", () => evaluate(0,
    "!!document.querySelector('.c3-room-invitation:popover-open .c3-invitation-more[open] svg[data-invitation-code]')"), Boolean);
  await browser(0, "screenshot", join(output, "room-invitation-qr.png"));
  await browser(0, "press", "Escape");
  await until("Escape closes the invitation and its inline QR together", () => evaluate(0,
    "!document.querySelector('.c3-room-invitation:popover-open')"), Boolean);
  const invitedSession = (await view(2)).sessionId;
  await browser(2, "open", invite);
  await until("open page enters hidden room from room invitation", () => view(2), value => value.connection === "connected" && value.state.channel.rooms.some(value => value.id === room.id && value.can.includes("read")));
  assert.equal((await view(2)).sessionId, invitedSession, "invitation navigation must retain the live endpoint");
  await evaluate(2, "localStorage.removeItem('piik.channel.credential')");
  await browser(2, "open", "about:blank");
  await browser(2, "open", invite);
  await until("fresh user enters hidden room from room invitation", () => view(2), value => value.connection === "connected" && value.state.channel.rooms.some(value => value.id === room.id && value.can.includes("read")));
  await capturedScreen(1, room.id);
  const memberName = (await view(1)).self.name;
  await roomSettings(0, room.id);
  await browser(0, "click", "dialog.c3-settings-dialog:is([open], :popover-open) .c3-room-members > summary");
  const rows = "dialog.c3-settings-dialog:is([open], :popover-open) .c3-room-members > .c3-room-member";
  const memberRows = await evaluate(0, `[...document.querySelectorAll(${JSON.stringify(rows)})].map(row => row.querySelector('.c3-room-member-action > span').textContent)`);
  const memberRow = memberRows.findIndex(label => label.startsWith(memberName + " #"));
  assert(memberRow >= 0, "the admitted member has a real access-management row");
  const row = `${rows}:nth-of-type(${memberRow + 1})`;
  await browser(0, "click", `${row} button`);
  const question = await evaluate(0, `document.querySelector(${JSON.stringify(row + " .c3-inline-confirm-panel p")}).textContent`);
  assert(question.includes(memberRows[memberRow]) && question.includes(room.name));
  await browser(0, "press", "Escape");
  assert(await evaluate(0, `document.activeElement === document.querySelector(${JSON.stringify(row + " button")})`));
  assert((await view(1)).state.channel.rooms.some(value => value.id === room.id));
  await browser(0, "click", `${row} button`);
  await browser(0, "click", `${row} .c3-inline-confirm-panel button[aria-label="Remove room access"]`);
  await until("revocation retires capture and history", async () => ({ view: await view(1), probe: await sample(1),
    history: await evaluate(1, `${hook}.snapshot().messagesByRoom[${JSON.stringify(room.id)}]`) }),
    value => !value.view.state.channel.rooms.some(value => value.id === room.id) && !value.history && value.probe.captures.every(track => track.state === "ended"));
  console.log("Hidden-room invitation admits a new user; revocation clears private history and capture");
  await browser(0, "press", "Escape");
  await browser(0, "set", "viewport", "390", "844");
  await roomSettings(0, room.id);
  await captureRoom(0, "private-room-settings-mobile.png");
  await browser(0, "press", "Escape");
}

// The scenario below is bound to the prototype's real session API, never a
// parallel test implementation of room state, routing or signaling.
await mkdir(output, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), "piik-channel-acceptance-"));
if (roomsOnly) await mkdir(join(temporary, "downloads"));
try {
  for (const index of active) {
    const script = join(temporary, `${index}.js`);
    if (!backupOnly) {
      let probe = captureProbe(String.fromCharCode(65 + index));
      if (scenario === "native" && index === 2) {
        // Roomless standby may start as soon as C enters the site.
        const source = await until("Native test source authenticates before the viewer", () => view(1), value => value.connection === "connected");
        probe += `;window.__channelProbe.rejectPeer(${JSON.stringify(source.sessionId)});`;
      }
      await writeFile(script, probe);
    }
    await browser(index, "open", `${origin}/${index === 0 ? `#owner=${encodeURIComponent(ownerKey)}` : ""}`);
  }
  const initial = [];
  for (const index of active) {
    await until(`browser ${index} authenticates`, () => evaluate(index,
      `${hook} ? ${hook}.snapshot().connection : 'no hook'`), value => value === "connected");
    if (!backupOnly) await action(index, `updateProfile({name:${JSON.stringify(String.fromCharCode(65 + index))},avatar:null})`);
    initial.push(await view(index));
  }
  const roomId = backupOnly ? undefined : initial[0].state.channel.rooms[0].id;
  if (!backupOnly) assert.equal(initial[0].self.id, initial[0].state.channel.ownerId);
  if (backupOnly) {
    await roomBackupControls();
    console.log(`Browser room backup UI acceptance passed; evidence: ${output}`);
  } else if (scenario === "identity") {
    await identityControls(roomId);
    console.log(`Identity image acceptance passed; evidence: ${output}`);
  } else if (scenario === "playback") {
    for (const index of active) await openListedRoom(index, "Living room");
    const publication = await capturedScreen(0, roomId);
    const watch = `.c3-monitor-offer[data-source-id=${JSON.stringify(publication)}] button[aria-label="Watch"]:enabled`;
    await browser(1, "wait", watch);
    await browser(1, "click", watch);
    await playing(1, publication);
    const screenConnections = await Promise.all(active.map(async index => {
      const direction = index === 0 ? "outgoing" : "incoming";
      const observed = await sample(index);
      const pair = (await view(index)).state.pairs.find(pair => pair[direction].some(flow => flow.publicationId === publication));
      const flowAt = observed.protocol.findIndex(event => event.pairs?.some(state => state.id === pair?.id && state[direction].includes(publication)));
      const connectedAt = observed.protocol.findIndex(event => event.type === "link_state" && event.pair === pair?.id && event.state === "connected");
      const probeAt = observed.protocol.findIndex(event => event.pairs?.some(state => state.id === pair?.id
        && state.rooms.length === 0 && state.incoming.length === 0 && state.outgoing.length === 0));
      assert(probeAt >= 0 && probeAt < connectedAt && connectedAt < flowAt, `Browser ${index} must connect a roomless pair before adding its screen flow`);
      return { index, pair: pair.id, probe: observed.protocol[probeAt], connected: observed.protocol[connectedAt], flow: observed.protocol[flowAt] };
    }));
    assert.equal(screenConnections[0].pair, screenConnections[1].pair, "both browsers use the same prepared pair");
    await playbackSettings(1, publication, true);
    await playbackSettings(0, publication, false);
    await narrowPlayback(1, roomId, publication);
    await action(0, `stopScreen(${JSON.stringify(publication)})`);
    await until("stopping screen retires the remote player", () => picture(1, publication), value => !value.received);
    const gridStops = await gridStopTargets(0);
    await writeFile(join(output, "playback-result.json"), JSON.stringify({ publication, screenConnections, stopped: true, gridStops }, null, 2));
    console.log("Playback settings keyboard acceptance passed");
  } else if (scenario === "app" || previews) {
    await appRoom({ previews, manualRelay, initial, serverRoom: roomId, browser, action, view, evaluate, until, sample,
      capturedScreen, playing, progressing, voicePublication, audioProgressing, hook, output });
    const check = previews ? "Native preview picker" : manualRelay ? "Linked App room (manual relay)" : "Linked App room (auto relay)";
    console.log(`${check} acceptance passed; evidence: ${output}`);
  } else if (scenario === "native") {
    await nativeRoom({ initial, serverRoom: roomId, captureRoom, openListedRoom, action, view, evaluate, until, sample, voicePublication, audioProgressing,
      capturedScreen, playing, progressing, assertNoError, hook, output });
    console.log(`Native room acceptance passed; evidence: ${output}`);
  } else if (scenario === "base") {
    await senderAllocationFailure();
    await roomBase(initial);
    console.log(`Room base acceptance passed; evidence: ${output}`);
  } else if (scenario === "hosts") {
    await roomOwner(initial, roomId);
    console.log(`Browser room-owner acceptance passed; evidence: ${output}`);
  } else if (roomsOnly) {
    await roomsAndFiles();
    console.log(`Room and file Browser acceptance passed; evidence: ${output}`);
  } else if (scenario === "lifecycle") {
    await lifecycle(roomId);
    console.log(`Focused lifecycle acceptance passed; evidence: ${output}`);
  } else {
  console.log("Five independent Browser sessions authenticated");

  // The continuing publisher hosts this room so a separate relay can leave.
  // Native acceptance separately checks Server-hosted paths.
  const roomId = await action(2, "createRoom({name:'Shared viewing',icon:'couch',access:'public',hidden:false})");
  for (const index of active) await openListedRoom(index, "Shared viewing");

  let secondPublisher = 1;
  let secondPublication = await capturedScreen(1, roomId);
  const primaryPublication = await capturedScreen(2, roomId);
  for (const index of [0, 3, 4]) await action(index, `watch(${JSON.stringify(secondPublication)})`);
  await action(4, `watch(${JSON.stringify(primaryPublication)})`);
  await Promise.all([
    ...[0, 3, 4].map(index => progressing(index, secondPublication)),
    progressing(4, primaryPublication),
  ]);
  assert(!(await view(3)).state.subscriptions.includes(primaryPublication), "D watches only B, even when it forwards C to E");
  assert.equal((await picture(3, primaryPublication)).frames, 0, "transit must not create an unrequested local player");
  const primaryTile = `article[data-source-id="${primaryPublication}"]`;
  await browser(4, "hover", primaryTile);
  await captureRoom(4, "desktop-two-sources.png");
  const watched = [primaryPublication, secondPublication];
  const subscriptionsBeforeFocus = (await view(4)).state.subscriptions;
  // A trial player may retire or take over while navigating. The foreground
  // must stay mounted until a prepared player in the same tile has a frame.
  const watchPlayers = async (index, ids) => {
    await evaluate(index, `(() => {
      const monitors = ${JSON.stringify(ids)}.map(id => {
        const tile = document.querySelector('article[data-source-id="' + id + '"]');
        let previous, foreground, failure;
        const check = () => {
          const players = [...tile.querySelectorAll('video')];
          const shown = players.filter(video => video.dataset.selected === 'true');
          const video = shown[0];
          if (!tile.isConnected || shown.length !== 1 || !video.srcObject || video.dataset.composited !== 'true')
            failure ??= 'missing foreground picture';
          else if (previous && (previous.get(video) !== video.srcObject ||
            (video !== foreground && previous.get(foreground) === video.srcObject)))
            failure ??= 'foreground remounted or replaced without a prepared stream';
          foreground = video;
          previous = new Map(players.map(player => [player, player.srcObject]));
        };
        check();
        const observer = new MutationObserver(check);
        observer.observe(tile, { childList: true, subtree: true, attributeFilter: ['data-selected'] });
        return () => { observer.disconnect(); check(); return failure; };
      });
      window.__checkPlayers = () => {
        delete window.__checkPlayers;
        return monitors.map(finish => finish()).filter(Boolean);
      };
      return true;
    })()`);
    return async () => {
      const failures = await evaluate(index, "window.__checkPlayers()");
      assert.deepEqual(failures, [], "layout changes preserve each active or prepared player");
    };
  };
  const switchLayout = async (button, layout) => {
    await browser(4, "hover", primaryTile);
    const check = await watchPlayers(4, watched);
    await browser(4, "click", `${primaryTile} button[aria-label^="${button}"]`);
    await browser(4, "wait", `.c3-monitor-grid.is-${layout}`);
    await check();
    assert.deepEqual((await view(4)).state.subscriptions, subscriptionsBeforeFocus);
  };
  await switchLayout("Focus", "focused");
  await switchLayout("Grid view", "grid");
  await Promise.all(watched.map(id => progressing(4, id)));
  console.log("Two simultaneous sources; D receives only B; E decodes both");

  const initialRoutes = await Promise.all([0, 3, 4].map(index => view(index)));
  const leaf = [0, 3, 4][initialRoutes.findIndex(value => !value.state.pairs.some(pair => pair.outgoing.some(flow => flow.publicationId === secondPublication)))];
  assert(leaf !== undefined, "distribution must have a leaf viewer");
  await action(leaf, `unwatch(${JSON.stringify(secondPublication)})`);
  await until("leaf stops watching", () => view(leaf), value => !value.state.subscriptions.includes(secondPublication));
  await action(leaf, `watch(${JSON.stringify(secondPublication)})`);
  await progressing(leaf, secondPublication);

  for (const index of [0, 1, 4]) await action(index, `joinVoice(${JSON.stringify(roomId)})`);
  const voices = await until("all three voice publications", async () => {
    const { state, sessionId } = await view(4);
    const publications = state.publications.filter(p => p.kind === "voice" && p.roomId === roomId);
    return {
      own: publications.find(p => p.sessionId === sessionId)?.id,
      remote: publications.filter(p => p.sessionId !== sessionId).map(p => p.id),
    };
  }, v => v.own && v.remote.length === 2);
  const playedVoices = voices.remote;
  await Promise.all(playedVoices.map(id => audioProgressing(4, id)));
  await until("actual native voice players are audible before deafen", () => voicePlayback(4, playedVoices), nativeVoicePlaying);
  await voicePlayback(4, playedVoices, true);
  // A picture may move from a relay to a direct path during deafen. Check
  // delivery of both pictures, and the exact grants, routes and tracks for voice.
  const voiceRoutes = async () => {
    await Promise.all(watched.map(id => progressing(4, id)));
    const { state } = await view(4);
    const bindings = state.pairs.flatMap(pair => {
      const speech = direction => pair[direction].filter(flow =>
        flow.selected && (flow.publicationId === voices.own || playedVoices.includes(flow.publicationId)))
        .map(flow => [pair.id, direction, flow.publicationId, flow.id, flow.inputFlowId]);
      return [...pair.rooms.map(room => [pair.id, "room", room]), ...speech("incoming"), ...speech("outgoing")];
    }).sort();
    const tracks = await Promise.all(playedVoices.map(id => voiceTrack(4, id)));
    assert(tracks.every(Boolean));
    return { bindings, tracks };
  };
  await audioProgressing(0, voices.own);
  const originalRoutes = await voiceRoutes();
  await action(4, `setDeafened(${JSON.stringify(roomId)}, true)`);
  await checkVoicePlayers(4, playedVoices, true);
  await Promise.all([audioProgressing(0, voices.own), ...playedVoices.map(id => audioReceiving(4, id))]);
  assert.deepEqual(await voiceRoutes(), originalRoutes, "local deafen must preserve voice delivery");
  await action(4, `setDeafened(${JSON.stringify(roomId)}, false)`);
  await checkVoicePlayers(4, playedVoices, false);
  await Promise.all(playedVoices.map(id => audioProgressing(4, id)));
  assert.deepEqual(await voiceRoutes(), originalRoutes, "undeafen must restore playback on the same tracks");
  console.log("Real voice samples arrive alongside picture sharing");

  // Auto may send all four copies on loopback. Exercise a real relay and its retirement.
  await action(2, `setScreenDirectLimit(${JSON.stringify(primaryPublication)}, 2)`);
  await until("primary source limited to two direct viewers", () => view(2), value =>
    value.state.publications.some(p => p.id === primaryPublication && p.directLimit === 2));
  for (const index of [1, 0, 3]) await action(index, `watch(${JSON.stringify(primaryPublication)})`);
  await Promise.all([0, 1, 3, 4].map(index => playing(index, primaryPublication)));
  const routed = await Promise.all(sessions.map((_, index) => view(index)));
  const relay = routed.findIndex((state, index) => index !== 2 && state.state.pairs.some(pair => pair.outgoing.some(flow => flow.publicationId === primaryPublication && flow.selected)));
  assert(relay >= 0, "bounded source fanout must produce an actual peer relay for four viewers");
  const sourceCopies = routed[2].state.pairs.filter(pair => pair.outgoing.some(flow => flow.publicationId === primaryPublication)).length;
  assert(sourceCopies > 0 && sourceCopies <= 2, "the source respects its direct limit");
  await action(secondPublisher, `stopScreen(${JSON.stringify(secondPublication)})`);
  secondPublisher = relay;
  secondPublication = await capturedScreen(relay, roomId);
  const watcher = relay === 4 ? 0 : 4;
  await action(watcher, `watch(${JSON.stringify(secondPublication)})`);
  await progressing(watcher, secondPublication);
  await action(secondPublisher, `stopScreen(${JSON.stringify(secondPublication)})`);
  await progressing(relay, primaryPublication);
  const relayView = await view(relay);
  assert(relayView.state.pairs.some(pair => pair.outgoing.some(flow => flow.publicationId === primaryPublication)), "own source retirement must retain another source's forwarding");
  console.log(`Browser ${relay} stopped its own source and keeps receiving/forwarding C`);

  const downstreamIndices = relayView.state.pairs.filter(pair => pair.outgoing.some(flow => flow.publicationId === primaryPublication && flow.selected))
    .map(pair => routed.findIndex(value => value.sessionId === pair.peerId));
  assert(downstreamIndices.length > 0 && downstreamIndices.every(index => index >= 0));
  const downstreamIndex = downstreamIndices[0];
  const transitPairs = relayView.state.pairs.filter(pair => pair.incoming.some(flow => flow.publicationId === primaryPublication) || pair.outgoing.some(flow => flow.publicationId === primaryPublication)).map(pair => pair.id).sort();
  await action(relay, `unwatch(${JSON.stringify(primaryPublication)})`);
  const transit = await until("relay stops local consumption", () => view(relay), value => !value.state.subscriptions.includes(primaryPublication));
  assert.deepEqual(transit.state.pairs.filter(pair => pair.incoming.some(flow => flow.publicationId === primaryPublication) || pair.outgoing.some(flow => flow.publicationId === primaryPublication)).map(pair => pair.id).sort(), transitPairs);
  await until("transit has no local player", () => picture(relay, primaryPublication), value => value.frames === 0);
  await Promise.all(downstreamIndices.map(index => progressing(index, primaryPublication, undefined, 30)));
  await action(relay, `watch(${JSON.stringify(primaryPublication)})`);
  await progressing(relay, primaryPublication);
  console.log("Unwatch stops the relay's local player and preserves its downstream frames and pair IDs");

  await openListedRoom(4, initial[0].state.channel.rooms[1].name);
  await progressing(4, primaryPublication);
  assert((await view(4)).state.subscriptions.includes(primaryPublication));
  const retainedScreen = `article[data-source-id="${primaryPublication}"]`;
  await until("browsing another room hides the retained screen", () => evaluate(4,
    `document.querySelector(${JSON.stringify(retainedScreen)})?.hidden`), value => value === true);
  const sharedRoomLink = '.c3-room-link[aria-label="Shared viewing"]';
  await showRoomList(4);
  await browser(4, "focus", sharedRoomLink);
  await browser(4, "press", "Enter");
  await browser(4, "wait", `${retainedScreen}:not([hidden])`);
  const beforeReconnect = (await view(4)).sessionId;
  await evaluate(4, "window.__channelProbe.sockets.filter(socket => socket.readyState === WebSocket.OPEN && new URL(socket.url).pathname === '/channel').forEach(socket => socket.close())");
  await action(4, "reconnect()");
  await until("same endpoint reconnects", () => view(4), value => value.connection === "connected" && value.sessionId === beforeReconnect);
  await progressing(4, primaryPublication);
  console.log("Room browsing and signaling reconnect preserve current media");

  await browser(relay, "close");
  const replacement = value => value.state.pairs
    .filter(pair => pair.peerId !== routed[relay].sessionId)
    .flatMap(pair => pair.incoming)
    .find(flow => flow.publicationId === primaryPublication && flow.selected);
  const repaired = await until("a new parent is selected after relay exit", () => view(downstreamIndex), replacement);
  const flow = replacement(repaired);
  const shown = () => evaluate(downstreamIndex, `window.__channelProbe.screen(${JSON.stringify(primaryPublication)})`)
    .then(screen => screen.inputs.find(input => input.flowId === flow.id && input.selected && input.displayed === "true"));
  const player = await until("replacement is displayed", shown, input => input?.elementId);
  const recovery = await progressing(downstreamIndex, primaryPublication);
  assert.equal(recovery.elementId, player.elementId);
  assert.equal((await shown())?.elementId, player.elementId);
  const current = await view(downstreamIndex);
  assert.equal(replacement(current)?.id, flow.id);
  assert(current.streams.includes(primaryPublication));
  console.log("Relay exit recovers its downstream subscription");

  const layoutIndex = relay === 4 ? 0 : 4;
  await browser(layoutIndex, "set", "viewport", "1440", "900");
  await browser(layoutIndex, "click", ".c3-site-name-action");
  await browser(layoutIndex, "click", '.c3-channel-menu:popover-open [role="menuitemradio"][aria-label="Full"]');
  await showRoomList(layoutIndex);
  if (await evaluate(layoutIndex, "!!document.querySelector('#c3-companion-trigger[aria-expanded=false]')"))
    await browser(layoutIndex, "click", "#c3-companion-trigger");
  await browser(layoutIndex, "wait", '.c3-shell[data-sidebars="list"][data-companion="chat"] .c3-chat-panel .c3-composer textarea');
  assert.equal(await evaluate(layoutIndex, "document.querySelector('.c3-chat-panel .c3-composer textarea').checkVisibility()"), true,
    "chat is available in the desktop side panel while viewing");
  await captureRoom(layoutIndex, "chat-desktop.png");
  await browser(layoutIndex, "click", ".c3-site-name-action");
  await browser(layoutIndex, "find", "role", "menuitem", "click", "--name", "Connection details", "--exact");
  await browser(layoutIndex, "wait", "#c3-connections-panel:popover-open .c3-connections-content");
  await browser(layoutIndex, "click", '#c3-connections-panel > header button[aria-label="Close"]');
  await until("connections closes", () => evaluate(layoutIndex,
    "!!document.querySelector('#c3-connections-panel:popover-open')"), open => !open);
  const checkPanes = await watchPlayers(layoutIndex, [primaryPublication]);
  await browser(layoutIndex, "set", "viewport", "390", "844");
  for (const lang of ["zh", "en"]) for (const theme of ["light", "dark"]) {
    await evaluate(layoutIndex, `(async () => {
      (await import('/src/client/ui/copy.ts')).setCopy({lang:${JSON.stringify(lang)}});
      (await import('/src/client/ui/theme.ts')).applyTheme(${JSON.stringify(theme)});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return true;
    })()`);
    const layout = await evaluate(layoutIndex, `({ lang: document.documentElement.lang, theme: document.documentElement.dataset.theme })`);
    assert(layout.lang.startsWith(lang), `language did not update: ${JSON.stringify(layout)}`);
    assert.equal(layout.theme, theme);
    await captureRoom(layoutIndex, `${lang}-${theme}-390.png`);
  }
  async function captureDrawer(selector, file) {
    await waitForDrawer(layoutIndex, selector);
    await captureRoom(layoutIndex, file);
  }
  const companion = "#c3-companion-trigger";
  // A single picture can show chat below it without a user-opened history entry.
  if (await evaluate(layoutIndex, "!!document.querySelector('#c3-companion-trigger[aria-expanded=true]')"))
    await browser(layoutIndex, "click", companion);
  await browser(layoutIndex, "click", companion + "[aria-expanded=false]");
  await browser(layoutIndex, "wait", '.c3-shell[data-companion="chat"] .c3-chat-panel .c3-composer textarea');
  await until("chat opens with its tab focused", () => evaluate(layoutIndex, "document.activeElement.id"),
    value => value === "c3-chat-tab");
  await browser(layoutIndex, "fill", ".c3-composer textarea", "A draft while checking the room");
  const beforePanes = await view(layoutIndex);
  await browser(layoutIndex, "click", "#c3-people-tab");
  await browser(layoutIndex, "wait", "#c3-people-tab[aria-selected=true]");
  await browser(layoutIndex, "wait", "#c3-people:not([hidden])");
  await browser(layoutIndex, "click", "#c3-chat-tab");
  await browser(layoutIndex, "wait", "#c3-chat-tab[aria-selected=true]");
  await browser(layoutIndex, "back");
  await until("one Back after switching tabs restores the trigger focus", () => evaluate(layoutIndex, "document.activeElement.id"),
    value => value === "c3-companion-trigger");
  await showRoomList(layoutIndex);
  await until("room list focuses its heading", () => evaluate(layoutIndex, "document.activeElement.id"),
    value => value === "c3-room-list-heading");
  await captureDrawer("#c3-room-list", "rooms-mobile.png");
  await browser(layoutIndex, "click", "#c3-rooms-trigger[aria-expanded=true]");
  await until("room list dismissal restores the trigger focus", () => evaluate(layoutIndex, "document.activeElement.id"),
    value => value === "c3-rooms-trigger");
  await showRoomList(layoutIndex);
  await browser(layoutIndex, "click", `.c3-room-link[aria-label=${JSON.stringify(initial[0].state.channel.rooms[1].name)}]`);
  await browser(layoutIndex, "click", companion + "[aria-expanded=false]");
  await until("people opens with its tab focused", () => evaluate(layoutIndex, "document.activeElement.id"),
    value => value === "c3-people-tab");
  await captureDrawer("#c3-companion", "people-mobile.png");
  await browser(layoutIndex, "click", companion + "[aria-expanded=true]");
  await browser(layoutIndex, "wait", '.c3-shell[data-companion="none"]:not([data-room-list-open], [data-overview])');
  await showRoomList(layoutIndex);
  await browser(layoutIndex, "click", sharedRoomLink);
  const visiblePicture = () => until("the primary picture is visible outside the drawers", () => evaluate(layoutIndex, `(() => {
    const shell = document.querySelector('.c3-shell:not([data-room-list-open], [data-overview])');
    const tile = shell?.querySelector('${retainedScreen}:not([hidden])');
    const video = tile?.querySelector('video[data-selected=true]');
    if (!video?.checkVisibility()) return false;
    const { x, y, width, height } = video.getBoundingClientRect();
    return width > 0 && height > 0 && tile.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })()`), visible => visible);
  await visiblePicture();
  // Ended shares still count as tiles. Only a single picture opens chat automatically on a tall phone.
  const multiple = await evaluate(layoutIndex, "document.querySelectorAll('article[data-source-id]:not([hidden])').length > 1");
  if (multiple) {
    await browser(layoutIndex, "wait", '.c3-shell[data-companion="none"] #c3-companion-trigger[aria-expanded=false]');
    // This room remembers Chat even though the other room last showed People.
    await browser(layoutIndex, "click", companion + "[aria-expanded=false]");
  }
  await browser(layoutIndex, "wait", '.c3-shell[data-panel-below] #c3-chat-tab[aria-selected=true]');
  await browser(layoutIndex, "wait", '.c3-shell[data-companion="chat"] .c3-chat-panel .c3-composer textarea');
  assert.equal(await evaluate(layoutIndex, "document.querySelector('.c3-composer textarea').value"), "A draft while checking the room");
  await browser(layoutIndex, "click", companion + "[aria-expanded=true]");
  await browser(layoutIndex, "wait", '.c3-shell[data-companion="none"]:not([data-room-list-open], [data-overview])');
  await visiblePicture();
  await checkPanes();
  const afterPanes = await view(layoutIndex);
  assert.equal(afterPanes.sessionId, beforePanes.sessionId);
  assert(afterPanes.state.subscriptions.includes(primaryPublication), "pane navigation retains the watched screen");
  await progressing(layoutIndex, primaryPublication);
  await writeFile(join(output, "result.json"), JSON.stringify({ scenarios: ["two sources", "selective watching", "voice", "fanout relay",
    "independent source stop", "transit without local watching", "room browsing", "signaling reconnect", "relay recovery", "bilingual themes at 390px", "chat, room and people drawers retain drafts and playback"],
    sourceCopies, relay, downstreamIndex }, null, 2));
  console.log(`Browser acceptance passed; evidence: ${output}`);
  }
} catch (error) {
  const evidence = await Promise.all(active.map(async index => ({
    url: await browser(index, "get", "url").catch(failure => ({ error: String(failure) })),
    errors: await browser(index, "errors").catch(failure => ({ error: String(failure) })),
    console: await browser(index, "console").catch(failure => ({ error: String(failure) })),
    view: await view(index).catch(failure => ({ error: String(failure) })),
    probe: await evaluate(index, "window.__channelProbe?.sample() ?? { text: document.body.innerText.slice(-1800) }")
      .catch(failure => ({ error: String(failure) })),
  })));
  await writeFile(join(output, "failure.json"), JSON.stringify({ error: String(error), evidence }, null, 2));
  throw error;
} finally {
  const closed = await Promise.allSettled(active.map(index => browser(index, "close")));
  closed.forEach((result, position) => {
    if (result.status === "rejected") {
      console.error("Failed to close browser session", sessions[active[position]], result.reason);
      process.exitCode = 1;
    }
  });
  await rm(temporary, { recursive: true, force: true });
}
