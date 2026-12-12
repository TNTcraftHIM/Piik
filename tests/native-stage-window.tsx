import { AppearanceSettings } from "../src/client/components/living/AppearanceSettings";
import { createRoot } from "react-dom/client";
import { HeaderControls } from "../src/client/components/living/Header";
import { ChannelWatchVideo } from "../src/client/channel/components/ChannelMedia";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { AppPageMedia } from "../src/client/channel/watch-media";
import { applyTheme } from "../src/client/ui/theme";
import { applyWindowCopy } from "../src/client/ui/copy";
import "../src/client/ui/native-window";

// The host owns the selected, real WebView2 child. Only its playback clock is a fixture.
const query = new URLSearchParams(location.search);
const state = { position: 1, volume: 1, muted: true, paused: true, rate: 1, duration: 15, readyState: 4, ended: false, buffered: null };
const media = new AppPageMedia({
  id: query.get("page")!, selectedCandidateId: query.get("candidate")!,
  read: async () => state, patch: async () => {}, listen: () => () => {}, focus: async () => {}, close: () => {},
});
applyTheme("light");
applyWindowCopy("en");
const root = createRoot(document.querySelector("main")!);
const idle = () => {};
const player = new WatchPlayer("fixture", true, media, render);
function render() {
  root.render(<><header className="c3-site-bar"><HeaderControls diagnosticControl={null} /></header>
    <ChannelWatchVideo player={player} owned paused label="Fixture" presentation="full" nativeStage
      theaterMode={false} onToggleTheater={idle} disabled={false} onPlayback={idle} onResume={idle}
      website originalPageAvailable onFocusWindow={idle} />
    <AppearanceSettings /></>);
}
void player.ready(new AbortController().signal).then(render);
