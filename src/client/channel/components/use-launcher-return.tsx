import { useState } from "react";
import { launcherReturn } from "../../native/activation";
import { useCopy } from "../../ui/copy";
import { ChannelConfirmDialog } from "./ChannelSettingsDialog";

/** The way back to the App's launcher. It asks first while `confirmLeave` says that something on this page would end. */
export function useLauncherReturn(confirmLeave: boolean, panel?: "settings") {
  const { t } = useCopy();
  const [asking, setAsking] = useState(false);
  const leave = launcherReturn(panel);
  const title = t("client.bookmarks.returnLauncher");
  return leave && {
    hasPopup: confirmLeave ? "dialog" as const : undefined,
    go: () => confirmLeave ? setAsking(true) : leave(),
    dialog: asking && <ChannelConfirmDialog navigates icon="arrowLeft" title={title} label={title}
      question={t("client.bookmarks.switchHint")} onClose={() => setAsking(false)} onConfirm={leave} />,
  };
}
