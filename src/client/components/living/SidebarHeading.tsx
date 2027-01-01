import type { ComponentProps, ReactNode } from "react";
import { BrandMark } from "./BrandMark";
import { Btn } from "./primitives";
import { Tooltip } from "./Tooltip";
import "./sidebar-heading.css";

export function SidebarHome({ label, onClick, ref, compact }: {
  label: string; onClick(): void; ref?: ComponentProps<"button">["ref"]; compact?: boolean;
}) {
  return <Tooltip text={label} place="below" align="start">
    <button ref={ref} type="button" aria-label={label} onClick={onClick}
      className={`lr-sidebar-home lr-btn ${compact ? "is-compact" : "is-dense"} is-quiet`}>
      <BrandMark size={30} motion="once" />
    </button>
  </Tooltip>;
}

export function SidebarToggle({ side = "left", ...props }: Pick<ComponentProps<typeof Btn>,
  "className" | "id" | "size" | "hint" | "textTooltip" | "title" | "controls" | "expanded" | "onClick"> & { side?: "left" | "right" }) {
  return <Btn icon={side === "right" ? "sidebarRight" : "sidebar"} quiet size="dense" textTooltip {...props} />;
}

export function SidebarHeading({ className, children }: { className: string; children: ReactNode }) {
  return <div className={`lr-sidebar-heading ${className}`}>{children}</div>;
}

export function WorkspaceSidebar({ className, ...props }: ComponentProps<"aside">) {
  return <aside className={`lr-workspace-sidebar ${className ?? ""}`} {...props} />;
}
