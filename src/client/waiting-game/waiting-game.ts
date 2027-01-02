import { waitingGameCopy } from "../locales/waiting-game";
import { Climb } from "./climb";
import { HALF_WIDTH, LEAST, Scene, UNDER } from "./scene";

/** A wait that can hold a round while it lasts. */
export interface WaitingGamePlace {
  /** What says that something is waited for. The game joins it, for its colours and its dialog. */
  wait: HTMLElement;
  /** What a person presses to start: the resting figure, which the game stands in for. */
  trigger: HTMLElement;
  /** Whether this wait can still hold a game. */
  canStart: boolean;
  /** The empty space around the figure: the page over it, or a picture's box. */
  room: "page" | Element;
  onPlay?(playing: boolean): void;
}

export interface WaitingGame {
  /** The space available for a jump above the resting figure. */
  fitsPicture(trigger: HTMLElement, picture: Element): boolean;
  /** Lends the game a wait until the returned call, which ends a round in it. The page's own loading and its connection
   *  are one wait in two steps: a round goes on from the one into the other. */
  lend(place: WaitingGamePlace): () => void;
}

declare global {
  interface Window {
    /** The HTML panel and the mounted page share one optional download and one round. */
    __piikLoadWaitingGame?: () => void;
    __piikEndEntryGame?: () => void;
    __piikWaitingGame?: WaitingGame;
  }
}

// The record belongs to this page, just like the round. It never broadcasts an invitation URL to another tab.
let pageBest = 0;
/** Away from the page for longer than this, a person comes back to a fresh start of what was on its way. */
const AWAY_S = .3;
/** After a fall a press still belongs to the jump before it. */
const AGAIN_S = .5;
/** Whoever has climbed this far knows the key. */
const KNOWN = 3;
/** The space a page keeps for its header. */
const PAGE_TOP = 56;
const ROOM_HEIGHT = 300, MARGIN = 8;
/** The height, the words and the way out stand beside one another down to this width, and the result takes one line below this height. */
const WORDS_WIDTH = 320, LOW = 200;
/** A picture that cannot hold even this scale keeps its normal wait. */
const LEAST_SCALE = .4;
/** Letters stay with the page's own shortcuts, as the key a person holds to talk. */
const KEYS = new Set(["Space", "ArrowUp", "Enter"]);

const STYLE = `:host{position:fixed;inset:auto;margin:0;padding:0;border:0;overflow:visible;background:none;color:var(--ink);font-size:12px;font-weight:400;line-height:16px;-webkit-user-select:none;user-select:none;--sink:0px}
:host([data-high]){--sink:16px}
button{all:unset;cursor:pointer;-webkit-tap-highlight-color:#0000}
.field{position:absolute;inset:0;touch-action:none;-webkit-touch-callout:none}
canvas{position:absolute;inset:0 auto 0 50%;translate:-50%;mask:linear-gradient(#0000,#000 30px calc(100% - var(--sink)),#0000),linear-gradient(90deg,#0000,#000 18px calc(100% - 18px),#0000);mask-composite:intersect}
b{font-size:30px;line-height:32px;font-variant-numeric:tabular-nums;transform-origin:0 60%}
.score{position:absolute;left:14px;top:8px;display:grid;text-align:start;color:var(--muted)}
.score b{color:var(--ink)}
.say{position:absolute;inset:clamp(12px,100% - 230px,26%) 8px auto;display:flex;flex-direction:column;align-items:center;text-align:center;text-wrap:balance;font-size:14px;line-height:20px}
:host([data-low]) .say{flex-direction:row;align-items:baseline;justify-content:center;gap:8px}
[data-record]{color:var(--live);font-weight:700}
.exit{position:absolute;right:8px;top:8px;width:28px;height:28px;display:grid;place-items:center;border-radius:8px;color:var(--muted)}
.exit:hover{background:color-mix(in srgb,var(--ink) 9%,#0000)}
.exit:focus-visible{outline:2px solid var(--action)}
:host([data-over]) .score{visibility:hidden}
@media (hover:none){.exit{width:40px;height:40px;right:2px;top:2px}}
@media (prefers-reduced-motion:no-preference){.up{animation:up .26s cubic-bezier(.3,1.6,.5,1)}}
@keyframes up{40%{transform:scale(1.22)}}`;
const CONTENT = `<style>${STYLE}</style><button class="field"><span class="score"><b></b><span></span></span><span class="say"></span></button><button class="exit"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 3l8 8m0-8-8 8"/></svg></button>`;

/** Whether no control has the keyboard. A press leaves the focus on its button, which is not where the person's keys are. */
const free = (target: Element): boolean => target === target.ownerDocument?.body || !!target.matches?.("button[data-pointer-focus]");

/** Measure the same space for the invitation, first frame and live resizing. */
function field(trigger: HTMLElement, room: WaitingGamePlace["room"]) {
  const art = trigger.querySelectorAll("svg");
  const figure = [...art].map(svg => svg.getBoundingClientRect()).find(rect => rect.height) ?? trigger.getBoundingClientRect();
  const middle = figure.left + figure.width / 2;
  // The mascot's feet sit just above the bottom edge of its drawing.
  const feet = figure.bottom - figure.height * .049;
  const view = trigger.ownerDocument.defaultView!;
  const area = room === "page" ? { top: PAGE_TOP, left: 0, right: view.innerWidth, bottom: view.innerHeight } : room.getBoundingClientRect();
  const across = 2 * Math.min(middle - area.left, area.right - middle), above = Math.min(ROOM_HEIGHT, feet - area.top - MARGIN);
  const scale = Math.min(1, across / (2 * HALF_WIDTH - 24), above / LEAST);
  if (room !== "page" && (scale < LEAST_SCALE || feet + UNDER * scale > area.bottom)) return;
  return { middle, feet, across, above, scale: Math.max(LEAST_SCALE, scale) };
}

export function createWaitingGame(): WaitingGame {
  let play: Play | undefined;
  const start = (place: WaitingGamePlace) => {
    if (play || !place.canStart || place.trigger.closest("[inert]") || !place.trigger.getClientRects().length
      || !field(place.trigger, place.room)) return false;
    play = new Play(place, () => { play = undefined; });
    return true;
  };
  return {
    fitsPicture: (trigger, picture) => !!field(trigger, picture),
    lend(place) {
      const { trigger } = place, doc = trigger.ownerDocument;
      const press = () => start(place);
      const key = (event: KeyboardEvent) => {
        const target = event.target as Element;
        // A real button answers its own keys; the figure in index.html only plays one.
        const own = target === trigger && trigger.localName !== "button" && (event.code === "Space" || event.code === "Enter");
        if (!own && !(event.code === "Space" && free(target))) return;
        if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
        if (start(place)) event.preventDefault();
      };
      trigger.addEventListener("click", press);
      doc.addEventListener("keydown", key);
      if (place.canStart && place.room === "page" && play?.place.room === "page" && !play.host.isConnected) play.enter(place);
      return () => {
        trigger.removeEventListener("click", press);
        doc.removeEventListener("keydown", key);
      };
    },
  };
}

/** From the press that starts the game until the person leaves it or the wait is over: round after round. */
class Play {
  readonly host: HTMLElement;
  place!: WaitingGamePlace;
  #view!: Window;
  #ended: () => void;
  #climb!: Climb;
  #scene: Scene;
  #field: HTMLButtonElement;
  #count: HTMLElement;
  #note: HTMLElement;
  #say: HTMLElement;
  #best = pageBest;
  #frame = 0;
  #last = 0;
  /** Seconds since the fall that ended the round. */
  #over = 0;
  #advice?: string;
  #planes = new Set<object>();

  constructor(place: WaitingGamePlace, ended: () => void) {
    this.#ended = ended;
    const doc = place.wait.ownerDocument;
    // Its own name keeps it clear of what a page says about its divs.
    this.host = doc.createElement("piik-waiting-game");
    this.host.popover = "manual";
    const shade = this.host.attachShadow({ mode: "open", delegatesFocus: true });
    shade.innerHTML = CONTENT;
    const [field, exit] = shade.querySelectorAll("button"), [count, note, say] = shade.querySelectorAll<HTMLElement>("b,.score span,.say");
    this.#field = field!;
    this.#count = count!;
    this.#note = note!;
    this.#say = say!;
    this.#scene = new Scene(this.host, doc.documentElement.hasAttribute("data-reduced-motion")
      || doc.defaultView!.matchMedia("(prefers-reduced-motion: reduce)").matches);
    field!.prepend(this.#scene.canvas);
    exit!.addEventListener("click", this.#end);
    field!.addEventListener("pointerdown", event => {
      if (event.button) return;
      event.preventDefault();
      field!.setPointerCapture(event.pointerId);
      field!.focus({ preventScroll: true });
      this.#press();
    });
    for (const type of ["pointerup", "pointercancel"]) field!.addEventListener(type, () => this.#climb.release());
    field!.addEventListener("contextmenu", event => event.preventDefault());
    // What holds the wait may answer presses of its own.
    for (const type of ["pointerdown", "click", "dblclick"]) this.host.addEventListener(type, event => event.stopPropagation());
    this.#begin(false);
    this.enter(place);
  }

  /** Stands in this wait, and goes on there as it was. */
  enter(place: WaitingGamePlace): void {
    if (this.place) this.#stop();
    this.place = place;
    const view = this.#view = place.wait.ownerDocument.defaultView!;
    this.#field.ariaLabel = this.#words("play");
    (this.#field.nextElementSibling as HTMLElement).ariaLabel = this.#words("close");
    this.#fit();
    view.addEventListener("keydown", this.#keyDown, true);
    view.addEventListener("keyup", this.#keyUp, true);
    place.onPlay?.(true);
    this.#last = view.performance.now();
    this.#frame = view.requestAnimationFrame(this.#tick);
  }

  #stop(): void {
    this.#view.cancelAnimationFrame(this.#frame);
    this.#view.removeEventListener("keydown", this.#keyDown, true);
    this.#view.removeEventListener("keyup", this.#keyUp, true);
    this.#keep();
  }

  #end = (): void => {
    const { wait, trigger, onPlay } = this.place, doc = wait.ownerDocument;
    const focused = doc.activeElement === this.host || doc.activeElement === doc.body;
    this.#stop();
    this.host.remove();
    trigger.style.visibility = "";
    if (focused) trigger.focus({ preventScroll: true });
    onPlay?.(false);
    this.#ended();
  };

  #words(key: "play" | "close" | "hint" | "stay" | "best" | "record" | "again"): string {
    const tag = this.place.wait.closest<HTMLElement>("[lang]")?.lang ?? "";
    const lang = (tag.startsWith("zh-Hant") ? tag : tag.slice(0, 2)) as keyof typeof waitingGameCopy;
    return (waitingGameCopy[lang] ?? waitingGameCopy.en)[`waitingGame.${key}`].replace("{count}", String(this.#best));
  }

  #begin(seated: boolean): void {
    const scene = this.#scene;
    const climb: Climb = this.#climb = new Climb({
      jump: () => scene.jump(),
      land: (on, off, exact) => {
        scene.land(on, off, exact);
        if (on) this.#grown();
      },
      stack: () => { scene.stack(); this.#grown(); },
      hit: by => { scene.hit(by); this.#fell(); },
    });
    this.#over = 0;
    this.#advice = undefined;
    delete this.host.dataset.over;
    scene.reset(this.#best, seated);
    this.#count.textContent = "0";
    climb.press();
    climb.release();
  }

  #grown(): void {
    const { classList } = this.#count;
    this.#count.textContent = String(this.#climb.height);
    classList.remove("up");
    void this.#count.offsetWidth;
    classList.add("up");
  }

  /** Under the height: the record, or that this is one. Above the tower: what the round has not shown yet. */
  #tell(): void {
    const { height, sliders } = this.#climb, plane = sliders.find(slider => !slider.layers), record = height > this.#best;
    if (plane && this.#planes.size <= 2) this.#planes.add(plane);
    const advice = this.#best < KNOWN && height < KNOWN ? "hint" : plane && this.#planes.size <= 2 ? "stay" : record ? "record" : "";
    if (this.#advice === advice) return;
    this.#advice = advice;
    this.#say.textContent = advice === "hint" || advice === "stay" ? this.#words(advice) : "";
    this.#note.textContent = !this.#best ? "" : this.#words(record ? "record" : "best");
    this.#note.toggleAttribute("data-record", record);
  }

  #fell(): void {
    const { height } = this.#climb, record = this.#keep(), doc = this.host.ownerDocument;
    this.#over = Number.MIN_VALUE;
    this.host.dataset.over = "";
    const line = (tag: string, text: string) => Object.assign(doc.createElement(tag), { textContent: text });
    const best = line("span", !this.#best ? "" : this.#words(record ? "record" : "best"));
    best.toggleAttribute("data-record", record);
    this.#say.replaceChildren(line("b", String(height)), best, line("span", this.#words("again")));
  }

  #keep(): boolean {
    const { height } = this.#climb, record = height > this.#best;
    if (record) pageBest = this.#best = height;
    return record;
  }

  #press(): void {
    if (!this.#over) this.#climb.press();
    else if (this.#over > AGAIN_S) this.#begin(true);
  }

  #keyDown = (event: KeyboardEvent): void => {
    const { host } = this, target = event.target as Element, exit = host.shadowRoot!.activeElement?.className === "exit";
    if (!host.isConnected || target !== host && !free(target) || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === "Escape") this.#end();
    else if (!KEYS.has(event.code) || exit) return;
    else if (!event.repeat) this.#press();
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  #keyUp = (event: KeyboardEvent): void => { if (KEYS.has(event.code)) this.#climb.release(); };

  /** Keeps the game where its figure is: the page may scroll, resize or add a line. */
  #fit(): boolean {
    const { wait, trigger, room } = this.place;
    const layout = field(trigger, room);
    if (!layout) return false;
    const { middle, feet, across, above, scale } = layout;
    const width = Math.min(across, Math.max(WORDS_WIDTH, 2 * HALF_WIDTH * scale)), height = Math.max(above, LEAST * scale);
    if (this.host.parentNode !== wait) {
      wait.append(this.host);
      this.host.showPopover();
      this.#field.focus({ preventScroll: true });
    }
    const drawn = height + UNDER * scale;
    this.#scene.resize(Math.min(width, 2 * HALF_WIDTH * scale), drawn, drawn / scale);
    this.host.toggleAttribute("data-low", drawn < LOW);
    trigger.style.visibility = "hidden";
    Object.assign(this.host.style, { left: `${middle - width / 2}px`, top: `${feet - height}px`, width: `${width}px`, height: `${drawn}px` });
    return true;
  }

  #tick = (now: number): void => {
    // The wait is over, and no next step of it has taken the round on.
    if (!this.host.isConnected || !this.place.canStart || this.place.wait.hidden
      || this.place.trigger.closest("[inert]") || !this.place.trigger.getClientRects().length) return this.#end();
    const gap = Math.max(0, now - this.#last) / 1_000, dt = Math.min(.034, gap);
    this.#last = now;
    if (gap > AWAY_S) this.#climb.breathe();
    if (!this.#fit()) return this.#end();
    // Small steps keep a fast cushion from passing through the figure between two frames.
    for (let left = dt; left > 0; left -= .008) this.#climb.step(Math.min(.008, left));
    if (this.#over) this.#over += dt;
    else this.#tell();
    this.#scene.draw(this.#climb, now, dt);
    this.host.toggleAttribute("data-high", this.#scene.high);
    this.#frame = this.#view.requestAnimationFrame(this.#tick);
  };
}
