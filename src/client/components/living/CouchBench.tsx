/** The shared couch silhouette; callers own seating and participant roles. */
export function CouchBench({ width, compact }: { width: number; compact?: boolean }) {
  const height = 108;
  return <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none"
    style={{ aspectRatio: `${width} / ${height * (compact ? 0.8 : 1)}` }} aria-hidden="true">
    <CouchShape width={width} />
  </svg>;
}

/** The couch drawn in a `width` by 108 box, for scenes that seat people in the same SVG. */
export function CouchShape({ width }: { width: number }) {
  return <>
    <path d={`M38 98v7m${width - 76} -7v7`} stroke="var(--frame)" strokeWidth="6" strokeLinecap="round" />
    <rect x="18" y="32" width={width - 36} height="65" rx="24" fill="var(--couch-dark)" />
    <rect x="28" y="24" width={width - 56} height="60" rx="23" fill="var(--couch)" />
    <rect x="28" y="76" width={width - 56} height="24" rx="10" fill="var(--couch)" />
    <path d={`M${width / 3} 79v16m${width / 3} -16v16`} stroke="var(--couch-dark)" strokeWidth="2" strokeLinecap="round" />
    <rect x="14" y="59" width="25" height="39" rx="12" fill="var(--couch-dark)" />
    <rect x={width - 39} y="59" width="25" height="39" rx="12" fill="var(--couch-dark)" />
  </>;
}
