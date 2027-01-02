/** The mascot's outline on its 32-unit square, shared with the explanatory cast and the waiting game. */
export const MASCOT = {
  frame: { x: 3.6, y: 7.8, width: 24.8, height: 18.2, rx: 5.4 },
  antenna: "M10.4 3.6 16 7.8 21.6 3.6",
  feet: "M9.8 29.2 12 26m10.2 3.2L20 26",
  leftEye: { cx: 11.4, cy: 17.5, r: 1.85 },
  rightEye: { cx: 20.6, cy: 17.5, r: 1.85 },
  wink: "M18.4 17.9c1.3-1.85 3.5-1.85 4.8 0",
} as const;
export const MASCOT_STROKE = 2.45;
