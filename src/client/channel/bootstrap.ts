import { takeClientLaunchBootstrap } from "../lib/app-launch";
import { applyLaunchCopy } from "../ui/copy";
import { initTheme } from "../ui/theme";
import { installBrowserDebug } from "../lib/debug";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";

const bootstrap = takeClientLaunchBootstrap();
if (bootstrap?.roomLayout && !readRoomPreferences("roomLayout")) {
  saveRoomPreferences({ roomLayout: bootstrap.roomLayout });
}
initTheme(bootstrap?.theme, bootstrap?.explicit?.includes("theme") ?? false);
if (bootstrap) applyLaunchCopy(bootstrap, bootstrap.explicit?.includes("copy") ?? false);
installBrowserDebug();
