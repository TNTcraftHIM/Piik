import type { ComponentProps, ReactNode } from "react";
import { BrandMark } from "./BrandMark";
import { Btn } from "./primitives";
import "./sidebar-heading.css";

export function SidebarHome({ label, onClick, ref, compact }: {
  label: string; onClick(): void; ref?: ComponentProps<"button">["ref"]; compact?: boolean;
}) {
  return <button ref={ref} type="button" aria-label={label} onClick={onClick}
    className={`lr-sidebar-home lr-btn ${compact ? "is-compact" : "is-dense"} is-quiet`}>
    <BrandMark size={30} motion="once" />
  </button>;
}

export function SidebarToggle(props: Pick<ComponentProps<typeof Btn>,
  "className" | "id" | "size" | "hint" | "textTooltip" | "title" | "controls" | "expanded" | "onClick">) {
  return <Btn icon="sidebar" quiet size="dense" textTooltip {...props} />;
}

export function SidebarHeading({ className, children }: { className: string; children: ReactNode }) {
  return <div className={`lr-sidebar-heading ${className}`}>{children}</div>;
}

export function WorkspaceSidebar({ className, ...props }: ComponentProps<"aside">) {
  return <aside className={`lr-workspace-sidebar ${className ?? ""}`} {...props} />;
}
