import type { Copy } from "../../ui/copy";
import "./channel-interface-control.css";

/** Keep the same order, labels and descriptions in the overview, channel menu and settings. */
export const interfaceOptions = (t: Copy["t"]) => [
  { value: "minimal", icon: "tv", label: t("channel.interfaceControl.minimal"),
    description: t("channel.interfaceControl.minimalDescription") },
  { value: "full", icon: "sidebar", label: t("channel.interfaceControl.full"),
    description: t("channel.interfaceControl.fullDescription") },
] as const;
