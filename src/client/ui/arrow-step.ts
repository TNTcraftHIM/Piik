const KEYBOARD_STEP_PX = 10;

/** How far one press of an arrow key moves a touch tool, or null for another key. */
export function arrowKeyStep(key: string): { dx: number; dy: number } | null {
  const dx = key === "ArrowLeft" ? -KEYBOARD_STEP_PX : key === "ArrowRight" ? KEYBOARD_STEP_PX : 0;
  const dy = key === "ArrowUp" ? -KEYBOARD_STEP_PX : key === "ArrowDown" ? KEYBOARD_STEP_PX : 0;
  return dx || dy ? { dx, dy } : null;
}
