import { ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { useCopy, type CopyKey } from "../../ui/copy";
import { LoadingStatus } from "./WaitingStatus";

/** The loading state owns the same Back, Escape and focus behavior as the requested dialog. */
export function LateStatus({ title, failed, onClose, sheet = false, closeDisabled }: {
  title: CopyKey; failed: boolean; sheet?: boolean; closeDisabled?: boolean; onClose(left?: boolean): void;
}) {
  const { t } = useCopy();
  return <ChannelSettingsDialog title={t(title)} compact={!sheet} sheet={sheet} dismissOnBackdrop={sheet} transient
    closeDisabled={closeDisabled} onClose={onClose} error={failed ? "deferred_module_load_failed" : null}>
    {!failed && <LoadingStatus compact label="common.loading" />}
  </ChannelSettingsDialog>;
}
