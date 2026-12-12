import type { ReactNode } from "react";

export function StageTv({
  hasEntry,
  live,
  children,
  label,
}: {
  hasEntry?: boolean;
  live?: boolean;
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="lr-tv">
      <div
        className={`lr-tv-screen${hasEntry ? " has-entry" : ""}${live ? " is-on" : ""}`}
        data-tooltip-player
        role="group"
        aria-label={label}
      >
        {children}
      </div>
      <div className="lr-tv-chin" />
    </div>
  );
}
