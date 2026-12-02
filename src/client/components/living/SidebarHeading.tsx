import type { ComponentProps, ComponentPropsWithoutRef, ReactNode } from "react";
import { Btn } from "./primitives";
import "./sidebar-heading.css";

export function SidebarToggle(props: Pick<ComponentProps<typeof Btn>,
  "id" | "size" | "hint" | "title" | "controls" | "expanded" | "onClick">) {
  return <Btn icon="sidebar" quiet size="dense" {...props} />;
}

export function SidebarHeading({ className, children }: { className: string; children: ReactNode }) {
  return <div className={`lr-sidebar-heading ${className}`}>{children}</div>;
}

export function WorkspaceSidebar({ className, ...props }: ComponentPropsWithoutRef<"aside">) {
  return <aside className={`lr-workspace-sidebar ${className ?? ""}`} {...props} />;
}
