export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "–:––";
  // Match the room clock before dropping partial seconds. MediaSource can end
  // a microsecond short of the same recording played directly.
  const value = Math.max(0, Math.floor(Math.round(seconds * 1000) / 1000));
  const hours = Math.floor(value / 3600), minutes = Math.floor(value / 60) % 60;
  return `${hours ? `${hours}:${String(minutes).padStart(2, "0")}` : minutes}:${String(value % 60).padStart(2, "0")}`;
}
