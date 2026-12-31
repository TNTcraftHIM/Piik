import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { Btn, NameTag } from "./primitives";
import type { RemoteControlRequest } from "../../native/wire";

// One participant requests remote control. The caller owns authorization.
export function RemoteControlRequestCard({ name, peerId, state, reason,
  failed, decisionDisabled, stopDisabled, onAllow, onDecline, onStop }: {
  name: string; peerId: string;
  state: RemoteControlRequest["state"]; reason?: RemoteControlRequest["reason"];
  failed?: boolean | CopyKey; decisionDisabled?: boolean; stopDisabled?: boolean;
  onAllow: () => void; onDecline: () => void; onStop: () => void;
}) {
  const { t } = useCopy();
  const pending = state === "pending";
  return <div className={`lr-remote-request${pending ? " is-pending" : ""}`} role="group" aria-label={name}>
    <NameTag name={name} identity={peerId} />
    {!pending && <div className="lr-remote-request-stop">
      <Btn movesAway icon="x" title="remote.stop" size="dense" textTooltip disabled={stopDisabled} onClick={onStop} />
    </div>}
    <div className="lr-remote-request-info">
      <p className="lr-remote-request-details">
        <Glyph name={pending ? "clock" : state === "suspended" ? "pause" : "mouse"} size={14} />
        <span>{t(pending ? "remote.waiting" : state === "suspended" ? reason === "route" ? "remote.hostRoute" : "remote.hostFocus" : "remote.controlling")}</span>
      </p>
      {failed && <p className="c3-settings-error" role="alert">{t(typeof failed === "string" ? failed : "remote.decisionFailed")}</p>}
    </div>
    {pending && <div className="lr-remote-request-actions">
      <Btn movesAway icon="x" title="remote.decline" cap="remote.decline" disabled={stopDisabled} onClick={onDecline} />
      <Btn movesAway icon="check" title="remote.allow" cap="remote.allow"
        disabled={decisionDisabled} onClick={onAllow} />
    </div>}
  </div>;
}
