import { useRef, useState, type ReactNode } from "react";
import { saveBlob } from "../../lib/download";
import { useCopy, type CopyKey } from "../../ui/copy";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { roomRestoreRecovery, type RoomRestoreRecovery } from "../hosting-api";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { WriterWait } from "./WriterWait";
import { useSettingsAction, type ClosedFormOutcome } from "../../ui/use-settings-action";

export function RoomRestoreResult({ message, unconfirmed = false, onClose }: {
  message: string; unconfirmed?: boolean; onClose?: () => void;
}) {
  const { t } = useCopy();
  return <div className="c3-backup-confirm">
    <p role="status">{message}</p>
    {onClose && <ChannelAction icon={unconfirmed ? "x" : "check"} primary label={t(unconfirmed ? "common.close" : "room.action.done")} onClick={onClose} />}
  </div>;
}

type RestoreResult = { roomId: string; cached: boolean };

function backupName(kind: "domain" | "room", target?: string) {
  // The room label is a suggestion for one local file, never a path.
  const name = target?.replace(/[<>:"/\\|?*\p{Cc}\p{Bidi_Control}]/gu, "_").trim();
  return `piik-${kind === "domain" ? "channel" : "room"}-backup${name ? `-${name}` : ""}.zip`;
}

/** File selection and confirmation are shared by backup consumers; the caller owns storage. */
export function BackupControls({ target, report, fileOwner, disabled, busy, onExport, onRestore, creation, available = true, kind = "room", signsIn = false, onClose, onRecovery, onRestored, onRestoreCommitted, children }: {
  /** What a restore replaces, as the page names it once this surface has closed; the file, unless given. */
  target?: string; report?: ClosedFormOutcome;
  fileOwner?: string; onRecovery?: (recovery: RoomRestoreRecovery) => void; onClose?: () => void; disabled?: boolean; busy: boolean; available?: boolean; onExport?: (signal: AbortSignal) => Promise<Blob>;
  onRestore(file: File): Promise<RestoreResult | void>; onRestored?: (result: RestoreResult | void) => void; onRestoreCommitted?: () => void; kind?: "room" | "domain";
  /** Room creation takes a copy as well as a backup: it opens the chosen file and asks to restore only a backup. */
  creation?: { inviteOnly: boolean; inspecting: boolean; inspect(file: File, restore: () => void): void };
  /** The export carries this person's sign-in, so whoever holds the file can use it. */
  signsIn?: boolean;
  /** The heading over these actions, where the surface around them does not name them already. */
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const input = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<{ file: File; owner?: string } | null>(null);
  const [recovery, setRecovery] = useState<RoomRestoreRecovery | null>(null);
  const [message, setMessage] = useState<CopyKey>();
  const { error, run, clearError } = useSettingsAction(true, undefined, report);
  const [active, setActive] = useState<"export" | "restore" | null>(null);
  // A submitted restore may itself replace the current identity.
  if (selection && selection.owner !== fileOwner && active !== "restore") setSelection(null);
  const file = selection?.file;
  const select = (chosen: File) => { setSelection({ file: chosen, owner: fileOwner }); clearError(); setMessage(undefined); };
  const restoreAction = t(kind === "room" ? "channel.backupControls.restoreFullBackup" : "channel.backupControls.restoreBackup");
  const start = (operation: "export" | "restore", work: Promise<void>) => {
    setMessage(undefined); setActive(operation);
    void work.finally(() => setActive(null));
  };
  const restored = (result: RestoreResult | void) => kind === "domain" ? "channel.backupControls.siteRestored"
    : result?.cached ? "channel.backupControls.roomRestored" : "channel.backupControls.roomRestoredWithoutFiles";
  const restore = (file: File) => start("restore", run(async signal => {
    try { return { result: await onRestore(file) }; }
    catch (error) {
      // The page a closed surface reports to offers the way on from the failure itself.
      if (signal.aborted) throw error;
      const recovery = roomRestoreRecovery(error);
      if (recovery) return { recovery };
      if (error instanceof Error && error.message === "domain_restored_connection_failed") return { committedError: error };
      throw error;
    }
  }, outcome => {
    if (outcome.recovery) {
      if (outcome.recovery !== "room_restore_unconfirmed") onRestoreCommitted?.();
      if (onRecovery) onRecovery(outcome.recovery);
      else setRecovery(outcome.recovery);
      return;
    }
    onRestoreCommitted?.();
    if (!outcome.committedError) onRestored?.(outcome.result);
    setSelection(null);
    if (outcome.committedError) throw outcome.committedError;
    setMessage(restored(outcome.result));
  }, { target: target ?? file.name, success: ({ result }) => restored(result) }));
  if (recovery) return <RoomRestoreResult
    message={channelErrorPresentation(recovery, t).message ?? ""}
    unconfirmed={recovery !== "room_restored_connection_failed"} onClose={onClose} />;
  if (!available && !file && !message && !error) return null;
  const scope = <p>{t(kind === "domain" ? "channel.backupControls.siteScopeNote" : "channel.backupControls.roomScopeNote")}</p>;
  return <section className="c3-backup-controls" aria-label={t(creation ? "room.create.import" : kind === "domain" ? "channel.backupControls.siteBackup" : "channel.backupControls.roomBackup")}>
    {children}
    {!creation && scope}
    {signsIn && onExport && <p>{t("channel.backupControls.roomCredentialNote")}</p>}
    {available && !file && <div className="c3-backup-actions">
      {onExport && <ChannelAction icon="save" quiet label={kind === "room" ? t("channel.backupControls.exportFullBackup") : t("channel.backupControls.exportBackup")} busy={active === "export"} disabled={disabled || busy || !!active}
        onClick={() => start("export", run(onExport, blob => {
          void run(() => saveBlob(blob, backupName(kind, target)));
        }))} />}
      <ChannelAction icon={creation ? "arrowUp" : "refresh"} quiet label={creation ? t("common.chooseFile") : restoreAction}
        disabled={disabled || busy || !!active} busy={creation?.inspecting} onClick={() => input.current?.click()} />
    </div>}
    <input ref={input} type="file" accept=".zip,application/zip" hidden onChange={event => {
      const chosen = event.target.files?.[0]; event.target.value = "";
      if (!chosen) return;
      if (creation) creation.inspect(chosen, () => select(chosen)); else select(chosen);
    }} />
    {file && <div className="c3-backup-confirm"><p>{file.name}</p>
      {creation && scope}
      {creation?.inviteOnly && <p>{t("room.backup.inviteOnlyNote")}</p>}
      <p>{t(kind === "domain" ? "channel.backupControls.confirmSiteRestore" : "channel.backupControls.confirmRoomReplace")}</p>
      {creation && <p>{t("channel.backupControls.confirmRoomRestore")}</p>}
      <div className="c3-form-actions"><ChannelAction icon="x" quiet label={t("common.cancel")} disabled={busy || !!active} onClick={() => { setSelection(null); clearError(); }} />
        <ChannelAction icon="refresh" danger label={restoreAction} disabled={disabled || busy || !!active} busy={active === "restore"} onClick={() => restore(file)} /></div>
    </div>}
    {message && <p role="status">{t(message)}</p>}
    {!creation && active && <WriterWait />}
    <ChannelSettingsError error={error} />
  </section>;
}
