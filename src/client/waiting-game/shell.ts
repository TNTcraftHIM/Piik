import { waitingGameCopy } from "../locales/waiting-game";
import { createWaitingGame } from "./waiting-game";

// A slow download may finish before the app, during the next wait or after it has ended.
const game = window.__piikWaitingGame = createWaitingGame();
const panel = document.getElementById("entry-failure"), wait = document.getElementById("entry-piika");
if (panel && !panel.hidden && wait && !wait.hidden) {
  const trigger = Object.assign(wait.firstElementChild as HTMLElement, { role: "button", tabIndex: 0 });
  const invite = document.getElementById("entry-invite")!;
  const copy = waitingGameCopy[panel.lang as keyof typeof waitingGameCopy] ?? waitingGameCopy.en;
  trigger.ariaLabel = copy["waitingGame.play"];
  invite.textContent = copy["waitingGame.invite"];
  const release = game.lend({ wait, trigger, canStart: true, room: "page",
    onPlay: playing => { invite.style.visibility = playing ? "hidden" : ""; } });
  window.__piikEndEntryGame = () => {
    release();
    delete window.__piikEndEntryGame;
  };
}
window.dispatchEvent(new Event("piik:waiting-game-ready"));
