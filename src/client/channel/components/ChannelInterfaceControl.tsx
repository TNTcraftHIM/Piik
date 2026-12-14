import type { Copy } from "../../ui/copy";
import "./channel-interface-control.css";

/** The two room layouts with what each puts first; the place menu and the first-use choice offer the same pair. */
export const interfaceOptions = (t: Copy["t"]) => [
  { value: "full", label: t("channel.interfaceControl.full"),
    description: t("channel.interfaceControl.fullDescription") },
  { value: "minimal", label: t("channel.interfaceControl.minimal"),
    description: t("channel.interfaceControl.minimalDescription") },
] as const;
