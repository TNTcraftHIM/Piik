import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import "./channel-connections.css";

export type ConnectionIndicatorState = "normal" | "connecting" | "recovering" | "failed";

/** Compact real-state signal bars trigger rendered beside a picture or voice target. */
export function ConnectionStatusButton({ state, labels, size = "dense", className, onClick }: {
  state: ConnectionIndicatorState;
  /** What each state means for this kind of source. */
  labels: Record<Exclude<ConnectionIndicatorState, "normal">, string>;
  size?: "dense" | "compact";
  className?: string;
  onClick(): void;
}) {
  const { t } = useCopy();
  const details = t("host.details");
  return <span className={className ? `c3-connection-status ${className}` : "c3-connection-status"} data-connection-state={state}>
    <Btn icon="bars" size={size} quiet textTooltip className="c3-connection-status-btn"
      hintTone={state === "failed" ? "bad" : state === "recovering" ? "warn" : state === "connecting" ? "busy" : undefined}
      title={{ text: state === "normal" ? details : `${details} · ${labels[state]}` }} hasPopup="dialog" onClick={onClick} />
  </span>;
}
