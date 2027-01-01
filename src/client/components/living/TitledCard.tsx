import { useCallback, useRef, type ReactNode, type RefObject } from "react";
import { Btn } from "./primitives";
import { useAnchoredPopover } from "./use-anchored-popover";
import { whenStill } from "../../ui/animation";

type Placement = Omit<NonNullable<Parameters<typeof useAnchoredPopover>[2]>, "enabled" | "scrollContent">;

/**
 * A titled contextual card: a native auto popover in the dialog role with its title and close control on one line,
 * an optional status line under them, a body that scrolls on its own and an optional row of actions that stays in
 * reach. It takes focus when it opens, as a dialog does, and reports its open state; the caller keeps that state and
 * the content. With an anchor it stands beside it, or above a phone docks as the settings sheet when its placement
 * asks; without one its own class places it.
 */
export function TitledCard({ id, title, label, status, footer, className, panel, anchor, placement, onOpenChange, children }: {
  id: string; title: ReactNode;
  /** The accessible name where the visible title does not say which room or share the card is about. */
  label?: string;
  /** A line under the title, such as the result of the card's last change. */
  status?: ReactNode;
  /** Actions that stay in reach while the body scrolls. */
  footer?: ReactNode;
  className?: string;
  /** For a caller that shows or hides the card itself. */
  panel?: RefObject<HTMLDivElement | null>;
  anchor?: RefObject<HTMLElement | null>;
  placement?: Placement;
  onOpenChange?(open: boolean): void;
  children?: ReactNode;
}) {
  const own = useRef<HTMLDivElement>(null), unanchored = useRef<HTMLElement>(null), content = useRef<HTMLDivElement>(null);
  const place = useAnchoredPopover(anchor ?? unanchored, panel ?? own, { ...placement, enabled: anchor !== undefined, scrollContent: content });
  const attach = useCallback((element: HTMLDivElement | null) => {
    // Native popover focus runs before the content mounts, so the dialog itself is focus's first stop.
    element?.setAttribute("autofocus", "");
    return place(element);
  }, [place]);
  return <div ref={attach} id={id} popover="auto" role="dialog" tabIndex={-1} data-sheet={placement?.sheet || undefined}
    aria-label={label} aria-labelledby={label === undefined ? `${id}-title` : undefined}
    // The card could cover what has the focus now. A press outside closes it by itself, and leaving the window keeps it.
    // A popover its own button opened stands over it, and would close with it.
    onBlur={event => {
      const card = event.currentTarget, next = event.relatedTarget;
      if (!next || card.contains(next)) return;
      // Let native light dismissal finish an outside press. Reclaiming the sheet's column now moves the button under it.
      if (placement?.sheet && next.matches(":active")) return;
      const opened = next.closest("[popover]")?.id;
      if (!opened || !card.querySelector(`[popovertarget="${CSS.escape(opened)}"]`)) card.hidePopover();
    }}
    className={className ? `lr-anchored-card lr-anchored-dialog ${className}` : "lr-anchored-card lr-anchored-dialog"}
    onToggle={event => {
      if (event.target !== event.currentTarget) return;
      const card = event.currentTarget;
      if (event.newState === "open") return onOpenChange?.(true);
      // A card that leaves with motion, as a sheet does, keeps its content until it has left.
      whenStill(card, () => { if (!card.matches(":popover-open")) onOpenChange?.(false); });
    }}>
    <header>
      <div className="lr-anchored-dialog-heading">
        <h3 id={`${id}-title`}>{title}</h3>
        <Btn icon="x" quiet size="compact" textTooltip title="common.close" popoverTarget={id} />
      </div>
      {status}
    </header>
    <div className="lr-anchored-dialog-body"><div ref={content} className="lr-anchored-dialog-content">{children}</div></div>
    {footer && <footer>{footer}</footer>}
  </div>;
}
