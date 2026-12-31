import { canSuggestApp } from "../components/living/AppConnectionButton";
import { useSurfaceDocument } from "../ui/panel-window";
import type { ChannelController } from "./types";

/** Opens the header's way to connect the App, while the App is not connected and this device has one to suggest. */
export function useConnectApp(channel: Pick<ChannelController, "connection" | "appConnected" | "appControlConnected">): (() => void) | undefined {
  const page = useSurfaceDocument();
  if (channel.connection !== "connected" || channel.appConnected || channel.appControlConnected || !canSuggestApp()) return;
  return () => {
    const app = page?.getElementById("c3-connect-app");
    app?.focus({ preventScroll: true });
    app?.click();
  };
}
