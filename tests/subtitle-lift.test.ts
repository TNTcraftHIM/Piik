import { expect, it, vi } from "vitest";
import { liftSubtitles } from "../src/client/components/living/subtitle-lift";

it("lifts only active automatic cues and leaves other track consumers in place", () => {
  class Cue {
    line: number | "auto" = "auto";
    text = "Hello";
  }
  vi.stubGlobal("VTTCue", Cue);
  const cue = new Cue(), placed = new Cue(), owner = vi.fn();
  placed.line = 3;
  const track = Object.assign(new EventTarget(), { mode: "showing", activeCues: [cue, placed], oncuechange: owner });
  const tracks = Object.assign([track], { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const events = new EventTarget();
  Object.assign(tracks, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  const video = { textTracks: tracks, getBoundingClientRect: () => ({ width: 320, height: 260, bottom: 260 }) };
  const controls = { getBoundingClientRect: () => ({ top: 195 }) };
  try {
    const stop = liftSubtitles(video as unknown as HTMLVideoElement, controls as HTMLElement);
    expect(track.oncuechange).toBe(owner);
    expect(cue.line).toBeLessThan(0);
    expect(placed.line).toBe(3);
    track.activeCues = [];
    track.dispatchEvent(new Event("cuechange"));
    expect(cue.line).toBe("auto");
    track.activeCues = [cue];
    tracks.pop();
    events.dispatchEvent(new Event("removetrack"));
    track.dispatchEvent(new Event("cuechange"));
    expect(cue.line).toBe("auto");
    tracks.push(track);
    events.dispatchEvent(new Event("addtrack"));
    expect(cue.line).toBeLessThan(0);
    track.mode = "disabled";
    events.dispatchEvent(new Event("change"));
    expect(cue.line).toBe("auto");
    track.mode = "showing";
    events.dispatchEvent(new Event("change"));
    cue.line = 4;
    stop();
    expect(cue.line).toBe(4);
    expect(track.oncuechange).toBe(owner);
    cue.line = "auto";
    track.dispatchEvent(new Event("cuechange"));
    events.dispatchEvent(new Event("change"));
    expect(cue.line).toBe("auto");
  } finally { vi.unstubAllGlobals(); }
});
