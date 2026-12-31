import type { ReactNode } from "react";

export function StageTv({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="lr-tv">
      <div
        className="lr-tv-screen has-entry"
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
