import { useLayoutEffect, useRef, useState } from "react";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { ChannelSnapshot } from "../protocol";
import type { ChannelController } from "../types";
import { ChannelIdentityMark } from "./ChannelIdentity";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import { ChannelSettingsDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-room-item.css";
import "./channel-room-controls.css";

export type RemovableRoom = ChannelSnapshot["channel"]["removableRooms"][number];

/** A room the site lets this viewer remove and shows no row for. There is nothing in it to open, so its one control is the removal. */
export function ChannelRemovableRoom({ channel, room, compact = false }: { channel: ChannelController; room: RemovableRoom; compact?: boolean }) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  const { error, run } = useSettingsAction(open);
  const label = room.name ?? t("channel.siteSettings.roomId", { id: room.id });
  // The site deletes what it holds; a room kept elsewhere only leaves this site's list.
  const deleteData = channel.state?.channel.hostingMode === "hosted";
  const removing = channel.pending.has(`delete:${room.id}`);
  const row = useRef<HTMLDivElement>(null);
  const shown = useRef(open);
  shown.current = open;
  useLayoutEffect(() => {
    const element = row.current;
    // A removed entry takes its dialog with it. The closing dialog hands focus back to this row,
    // which is leaving too, so the list's heading takes it once both are gone.
    return () => {
      const page = element?.ownerDocument;
      if (page && (shown.current || element.contains(page.activeElement)))
        page.defaultView?.requestAnimationFrame(() => page.getElementById("c3-room-list-heading")?.focus());
    };
  }, []);
  // The list row wrapper gives this entry the edges every room row has.
  return <div ref={row} className="c3-room-list-item"><div className="c3-room-item" data-compact={compact || undefined} data-settings-open={open || undefined}>
    <Tooltip className="c3-room-label" {...(compact ? { text: label } : { overflow: { text: label, selector: "strong" } })}>
      <button type="button" className="lr-btn is-quiet c3-room-link" aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <ChannelIdentityMark icon={room.icon ?? "couch"} size={21} />
        {!compact && <strong>{label}</strong>}
        {!compact && <span className="c3-room-activity" aria-hidden="true"><Glyph name="lock" size={14} /></span>}
      </button>
    </Tooltip>
    {open && <ChannelSettingsDialog title={label} caption={t("room.settings.title")} onClose={() => setOpen(false)}>
      <div className="c3-settings-body"><div className="c3-settings-panels"><section>
        <p className="c3-settings-offline">{t(room.name ? "room.settings.notInRoom" : "room.settings.identifierOnly")}</p>
        <section className="c3-room-removal">
          <ChannelInlineConfirm key={String(deleteData)} size="dense" label={t(deleteData ? "room.action.delete" : "room.action.remove")}
            question={t(deleteData ? "room.settings.confirmHostedDelete" : "room.settings.confirmRemove", { name: label })}
            busy={removing} disabled={channel.connection !== "connected" || removing}
            onConfirm={() => {
              void run(async signal => {
                const result = await channel.deleteRoom(room.id, deleteData, signal);
                if (deleteData && !result.dataRemoved) throw new Error("room_data_removal_unconfirmed");
              });
            }} />
          <ChannelSettingsError error={error ?? (channel.errorRoomId === room.id ? channel.error : null)} />
        </section>
      </section></div></div>
    </ChannelSettingsDialog>}
  </div></div>;
}
