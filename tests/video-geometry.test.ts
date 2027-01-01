import { afterEach, expect, it, vi } from "vitest";
import { applyVideoRotation, picturePoint, pictureRect, type VideoRotation } from "../src/client/media/video-geometry";

afterEach(() => vi.unstubAllGlobals());

// Model object-fit clipping before CSS rotates the video, independently of the player clipping afterwards.
for (const [w, h] of [[360, 640], [640, 360], [379.5, 283.25]]) {
  for (const [sw, sh] of [[1920, 1080], [1080, 1920]]) {
    for (const fit of ["contain", "cover", "fill"] as const) {
      it.each([0, 90, 180, 270] as const)(fit + " in " + w + "×" + h + " from " + sw + "×" + sh + " at %i°", (turn: VideoRotation) => {
        const sideways = turn % 180 !== 0;
        const [rw, rh] = sideways ? [sh, sw] : [sw, sh];
        const factor = (fit === "cover" ? Math.max : Math.min)(w / rw, h / rh);
        const expected = fit === "fill" ? [w, h] : [rw * factor, rh * factor];
        const parentElement = { style: { width: String(w), height: String(h) } };
        vi.stubGlobal("getComputedStyle", (element: HTMLElement) => element.style);
        for (const held of [false, true]) {
          const retained = held && fit !== "fill";
          const unturned = (fit === "cover" ? Math.max : Math.min)(w / sw, h / sh);
          const [width, height] = retained ? [sw * unturned, sh * unturned] : [w, h];
          let transform = "";
          const style = { width: String(width), height: String(height), objectFit: fit as string, clipPath: "",
            setProperty: (_: string, value: string) => { transform = value; }, removeProperty() { this.clipPath = ""; } };
          const video = { videoWidth: held ? 0 : sw, videoHeight: held ? 0 : sh, style, dataset: { pictureFit: fit },
            parentElement } as unknown as HTMLVideoElement;
          applyVideoRotation(video, turn, retained ? { width: sw, height: sh } : undefined);
          const [sx, sy] = transform.match(/scale\(([^,]+), ([^)]+)\)/)!.slice(1).map(Number);
          const scale = (style.objectFit === "cover" ? Math.max : Math.min)(width / sw, height / sh);
          const [pw, ph] = style.objectFit === "fill" ? [width, height] : [sw * scale, sh * scale];
          const [cx, cy] = style.clipPath ? style.clipPath.match(/[\d.e+-]+(?=px)/g)!.map(Number).reverse() : [0, 0];
          const [x, y] = [Math.min(pw, width - 2 * cx) * sx, Math.min(ph, height - 2 * cy) * sy];
          const [shownW, shownH] = sideways ? [y, x] : [x, y];
          expect(Math.min(w, shownW)).toBeCloseTo(Math.min(w, expected[0]));
          expect(Math.min(h, shownH)).toBeCloseTo(Math.min(h, expected[1]));
          const [bw, bh] = sideways ? [height * sy, width * sx] : [width * sx, height * sy];
          Object.assign(video, { getBoundingClientRect: () => ({ left: (w - bw) / 2, top: (h - bh) / 2, width: bw, height: bh }) });
          if (held) { expect(pictureRect(video)).toBeNull(); continue; }
          const rect = pictureRect(video)!;
          expect(rect.width).toBeCloseTo(expected[0]);
          expect(rect.height).toBeCloseTo(expected[1]);
          const dx = Math.min(w, rect.width) / 4, dy = Math.min(h, rect.height) / 4;
          const point = picturePoint(video, w / 2 + dx, h / 2 + dy)!;
          const [u, v] = [dx / expected[0], dy / expected[1]];
          const [a, b] = [[u, v], [v, -u], [-u, -v], [-v, u]][turn / 90];
          expect(point.x).toBeCloseTo(.5 + a);
          expect(point.y).toBeCloseTo(.5 + b);
        }
      });
    }
  }
}

it("restores the requested fit on the same video after rotating or switching modes", () => {
  vi.stubGlobal("getComputedStyle", (element: HTMLElement) => element.style);
  const style = { width: "360", height: "640", objectFit: "cover", setProperty() {}, removeProperty() {} };
  const video = { style, dataset: { pictureFit: "cover" }, videoWidth: 1920, videoHeight: 1080 } as unknown as HTMLVideoElement;
  applyVideoRotation(video, 90);
  applyVideoRotation(video, 180);
  expect(style.objectFit).toBe("cover");
  applyVideoRotation(video, 270);
  video.dataset.pictureFit = "contain";
  applyVideoRotation(video, 270);
  expect(style.objectFit).toBe("contain");
});
