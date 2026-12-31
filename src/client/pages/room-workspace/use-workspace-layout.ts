import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent } from "react";
import { readRoomPreferences, saveRoomPreferences, type RoomLayout } from "../../lib/room-preferences";
import { useElementLayout } from "../../lib/use-element-size";
import { onPhone, workspaceLayout } from "../../lib/workspace-metrics";
import { observeRoomSwipe, type RoomSwipe } from "./room-swipe";
import { motionDuration, whenStill } from "../../ui/animation";
import { closeOverDrawers, recordedLayers, useLayer, type Drawer } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { elementVisible } from "../../ui/element-visible";
import { keyboardFocus, usesTouchInput } from "../../ui/pointer-focus";
import { HOVER_ENTER_MS } from "../../components/living/Tooltip";
import { useSidebarRail } from "../../components/living/use-sidebar-rail";
import { useSourceFocus } from "./use-source-focus";

/** After a room action removes or moves its button, a second click could hit the next item. */
export function useWorkspaceClickGuard() {
  const sequence = useRef<Document | null>(null);
  return (event: MouseEvent<HTMLElement>) => {
    const hit = event.target as Element;
    if (event.detail <= 1) {
      sequence.current = event.type === "click" && event.detail === 1
        ? hit.closest("button[data-moves-away]")?.ownerDocument ?? null : null;
      return false;
    }
    if (sequence.current !== hit.ownerDocument) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
}

// Moving the header between the panel and the top bar remounts its tabs.
// Wait for the new ones and leave any focus the user moved elsewhere alone.
function companionHead(node: HTMLDivElement | null) {
  if (!node) return;
  return () => {
    const page = node.ownerDocument;
    const active = page.activeElement;
    if (!active || !node.contains(active)) return;
    const id = active.getAttribute("id");
    if (!id) return;
    queueMicrotask(() => {
      if (page.activeElement !== page.body) return;
      page.getElementById(id)?.focus({ preventScroll: true });
    });
  };
}

const PEEK_LEAVE_MS = 500;

type RoomPanel = Exclude<Drawer, "join" | "rooms">;

/** What the room's side panel shows: "auto" follows the pictures and the width until the person chooses; "none" is
    their own closing. */
type Companion = "auto" | "none" | RoomPanel;

/** The room workspace's arrangement: its form from its width, the room list and the side panel. What is open belongs to
    this page, at every width: a panel the person opened is a column on a wide window and a drawer on a phone, and the
    list is a drawer where it has no column. A drawer is a layer over the room, so Back closes it and a reload opens it
    again. The list's fold is the person's saved preference. */
export function useWorkspaceLayout({ layout, onLayoutChange, identity, roomId, overview, loaded, joining = false, readable, unread, pictureCount, theaterVisible, sessionId }: {
  layout: RoomLayout;
  onLayoutChange(value: RoomLayout): void;
  /** The lifetime key of the person in this channel. */
  identity: string;
  roomId: string;
  overview: boolean;
  /** The channel directory has arrived. */
  loaded: boolean;
  /** An invitation is still showing the entry form for an unlisted room. */
  joining?: boolean;
  /** The room on screen admits this person. */
  readable: boolean;
  /** Its chat holds messages this person has not read. */
  unread: boolean;
  /** Pictures, capture preparations and OBS shares waiting for their first picture on this room's stage. */
  pictureCount: number;
  theaterVisible: boolean;
  sessionId: string | null;
}) {
  const ownerDocument = useSurfaceDocument();
  const [workspaceElement, workspace] = useElementLayout(() => [ownerDocument?.documentElement.clientWidth ?? 640,
    ownerDocument?.documentElement.clientHeight ?? 720] as const, workspaceLayout);
  const { phone } = workspace;
  const [shellElement, setShellElement] = useState<HTMLElement | null>(null);
  const shellRef = useCallback((element: HTMLElement | null) => {
    const measuring = workspaceElement(element);
    setShellElement(element);
    return () => { measuring?.(); setShellElement(null); };
  }, [workspaceElement]);
  useSourceFocus(shellElement);
  const minimal = layout === "minimal";
  const personalBar = !phone && (minimal || workspace.shortHeight);
  const bar = phone || personalBar;
  // The invitation form starts clear and never changes the home or room preference.
  const [companion, setCompanion] = useState<Companion>("auto");
  const [homePanel, setHomePanel] = useState<Companion>("auto");
  const [entryPanel, setEntryPanel] = useState<Companion>("none");
  if (phone && !overview && homePanel !== "auto") setHomePanel("auto");
  if (!joining && entryPanel !== "none") setEntryPanel("none");
  const pagePanel = joining ? entryPanel : overview ? homePanel : companion;
  const setPagePanel = joining ? setEntryPanel : overview ? setHomePanel : setCompanion;
  // The drawer a reload opens again belongs to the place it stood over, known once the channel has loaded.
  const [restored, setRestored] = useState(() =>
    recordedLayers().find((name): name is RoomPanel => name === "people" || name === "chat"));
  if (loaded && restored) {
    setRestored(undefined);
    if (!joining && (!overview || restored === "people")) setPagePanel(restored);
  }
  // Theater opens with the picture alone, and its panel ends with it: leaving shows the room as it was.
  const [theaterPanel, setTheaterPanel] = useState<"none" | RoomPanel>("none");
  if (!theaterVisible && theaterPanel !== "none") setTheaterPanel("none");
  // Where the list has no column, it stands over the room.
  const [listOverRoom, setListOverRoom] = useState(() => recordedLayers().includes("rooms"));
  // The panel each room showed last, reopened by the panel's toggle.
  const lastPanels = useMemo(() => new Map<string, RoomPanel>(), [identity]);
  const [roomListFolded, setRoomListFolded] = useState(() => readRoomPreferences("roomListFolded"));
  // Where the list is a column, the room it was opened in beside a picture.
  const [roomListBeside, setRoomListBeside] = useState<string | null>(null);
  // Minimal's list on a wide window: concealed or a pinned column. Hover and focus peek the next form a collapsed list
  // has: the rail where Minimal conceals it, the full list where Full keeps the rail.
  const [minimalListOpen, setMinimalListOpen] = useState(false);
  // The form Minimal showed last, which the list keeps while it leaves.
  const [minimalListForm, setMinimalListForm] = useState<"rail" | "list">("rail");
  const [roomListPeek, setRoomListPeek] = useState(false);
  const [layoutMotion, setLayoutMotion] = useState<"to-minimal" | "to-minimal-rail" | "to-full">();

  const hasPictures = pictureCount > 0;
  const connectionsAvailable = !overview && readable;
  const mainChatOpen = connectionsAvailable && !hasPictures && !minimal;
  const chatInPanel = connectionsAvailable && !mainChatOpen;
  // A phone shows the panel below its pictures while both stay usable; otherwise the panel covers the room when opened.
  const panelBelow = phone && hasPictures && workspace.panelFitsBelowPicture;
  // When the keyboard or rotation leaves less space, keep the active composer in place without opening a drawer or moving focus.
  const [editingChat, setEditingChat] = useState(false);
  const chatFits = phone ? pictureCount === 1 && panelBelow : workspace.picturesFitWithChat;
  const showChat = chatFits || (pictureCount === 1 && editingChat);
  const defaultCompanion = minimal ? "none"
    : overview ? workspace.picturesFitWithRoomListAndCompanion ? "people" : "none"
    : chatInPanel && showChat ? "chat" : "none";
  const chosen = restored ?? pagePanel;
  const requested = chosen === "auto" ? defaultCompanion : chosen;
  const available = (panel: "none" | RoomPanel) =>
    !loaded || (panel === "chat" && !chatInPanel) ? "none" : panel;
  // The page the room can show now, before a list covers it.
  const roomPanel = available(requested);
  const panelNow = theaterVisible ? available(theaterPanel) : roomPanel;
  // A narrow window borrows the room drawer. Only a window with space for
  // a column can use or change a desktop pin.
  const canDockList = workspace.roomListFits;
  const roomListCoversRoom = !canDockList && listOverRoom;
  // The list covers the room as it stands. Only a panel that covers the room itself makes way for it.
  const visibleCompanion = phone && roomListCoversRoom && !panelBelow ? "none" : panelNow;
  const companionShown = visibleCompanion !== "none";
  // On a phone the list hides the panel below it, so the panel's button opens the panel instead of closing it unseen.
  const companionExpanded = companionShown && !(phone && roomListCoversRoom);
  // A closing panel keeps its page until it has left.
  const [panel, setPanel] = useState<{ roomId: string; page: "none" | RoomPanel }>({ roomId, page: visibleCompanion });
  if (companionShown && (panel.roomId !== roomId || panel.page !== visibleCompanion)) setPanel({ roomId, page: visibleCompanion });
  const panelPage = companionShown || panel.roomId !== roomId || (panel.page === "chat" && !chatInPanel) ? visibleCompanion : panel.page;
  useLayoutEffect(() => companionShown || panelPage === "none" ? undefined
    : whenStill(ownerDocument?.getElementById("c3-companion"), () => setPanel({ roomId, page: "none" })), [companionShown, panelPage, roomId, ownerDocument]);
  // Hiding a focused panel may skip blur. Its previous editor cannot keep a later panel open.
  if (editingChat && visibleCompanion !== "chat") setEditingChat(false);
  const minimalPinned = minimal && canDockList && minimalListOpen;
  if (!minimal && minimalListOpen) setMinimalListOpen(false);
  const besidePicture = !!roomId && roomListBeside === roomId;
  const autoFold = hasPictures && !(companionShown
    ? workspace.picturesFitWithRoomListAndCompanion : workspace.picturesFitWithRoomList);
  // An open list becomes the column a wider window has for it, also where the picture would fold it.
  if (canDockList && listOverRoom) {
    setListOverRoom(false);
    if (!minimal && autoFold) setRoomListBeside(roomId);
  }
  const roomListColumn = minimal ? minimalPinned : canDockList && (besidePicture || (!autoFold && !roomListFolded));
  const roomListRail = !phone && !roomListColumn;
  const roomListScrim = roomListCoversRoom && !phone;
  const roomListOpen = minimalPinned || roomListCoversRoom;
  const roomListExpanded = roomListColumn || roomListCoversRoom;
  // Opening either column beside a picture keeps the other one in place.
  const keepRoomListBeside = () => { if (!minimal && roomListColumn && hasPictures) setRoomListBeside(roomId); };
  const canPeek = roomListRail && !roomListOpen;
  if (!canPeek && roomListPeek) setRoomListPeek(false);
  if (minimal && roomListOpen && minimalListForm !== "list") setMinimalListForm("list");
  if (minimal && canPeek && roomListPeek && minimalListForm !== "rail") setMinimalListForm("rail");
  const roomSidebar = useRef<HTMLElement>(null);
  const roomListFolding = canPeek
    && (minimal ? layoutMotion === "to-minimal-rail" || (!layoutMotion && minimalListForm === "rail") : !roomListPeek);
  const sidebarRail = useSidebarRail(roomListFolding, roomSidebar);
  const roomListCompact = sidebarRail === "folded";
  const roomListBrief = useSidebarRail(!phone && !roomListExpanded, roomSidebar) === "folded";
  const roomListHidden = minimal && canPeek && !roomListPeek;
  if (layoutMotion && (phone || (layoutMotion !== "to-full" && (roomListPeek || roomListOpen)))) setLayoutMotion(undefined);
  const switchLayout = (value: RoomLayout) => {
    if (value === layout) return onLayoutChange(value);
    const sidebar = roomSidebar.current;
    const view = sidebar?.ownerDocument.defaultView;
    const animated = !phone && Boolean(sidebar && view && typeof view.getComputedStyle === "function"
      && motionDuration(sidebar, "surface") > 0);
    setLayoutMotion(animated
      ? (value === "minimal" ? (roomListExpanded ? "to-minimal" : "to-minimal-rail") : "to-full")
      : undefined);
    onLayoutChange(value);
  };
  useLayoutEffect(() => {
    if (!layoutMotion) return;
    const target = layoutMotion === "to-full"
      ? (personalBar ? roomSidebar.current : roomSidebar.current?.parentElement)
      : roomSidebar.current?.querySelector<HTMLElement>(".c3-room-list-surface");
    if (!target) { setLayoutMotion(undefined); return; }
    return whenStill(target, () => setLayoutMotion(undefined));
  }, [layoutMotion, layout, phone]);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearPeekTimer = useCallback(() => {
    if (peekTimer.current !== undefined) { clearTimeout(peekTimer.current); peekTimer.current = undefined; }
  }, []);
  const closeRoomListPeek = useCallback(() => {
    clearPeekTimer();
    setRoomListPeek(false);
  }, [clearPeekTimer]);
  useEffect(() => {
    if (!canPeek) clearPeekTimer();
    return clearPeekTimer;
  }, [canPeek, clearPeekTimer]);
  const peekSurface = () => personalBar ? roomSidebar.current : roomSidebar.current?.parentElement ?? roomSidebar.current;
  // Only the list that floats over the room answers Escape. A list pinned open is a column until its button closes it.
  useLayer(roomListPeek, () => {
    clearPeekTimer();
    if (peekSurface()?.contains(ownerDocument?.activeElement ?? null)) ownerDocument?.getElementById("c3-rooms-trigger")?.focus();
    setRoomListPeek(false);
  });

  // What a person opens or closes over the room moves focus as a dialog does, once the page shows it. A drawer that a
  // width makes or retires, or that a closing list uncovers, leaves focus where it is, and so does a swipe until the
  // next press or key: a touch has no place for focus to keep, and moving it would only draw its ring.
  const swiped = useRef(false);
  const openers = useRef<Partial<Record<"list" | "panel", HTMLElement>>>({});
  const [moved, setMoved] = useState<{ drawer: "list" | "panel"; open: boolean } | null>(null);
  const moveFocus = (drawer: "list" | "panel", open: boolean) => {
    if (swiped.current) delete openers.current[drawer];
    else setMoved({ drawer, open });
  };
  useEffect(() => {
    if (!moved || !ownerDocument) return;
    const { drawer, open } = moved, list = drawer === "list";
    const active = ownerDocument.activeElement, view = ownerDocument.defaultView;
    const lost = !active || active === ownerDocument.body;
    const inside = !lost && !!active.closest(list ? "#c3-room-list, .c3-identity" : "#c3-companion, .c3-companion-head");
    if (open) {
      // A mention has already put the caret in the newly opened chat.
      if (!list && inside && active.closest("#c3-chat-panel")) return;
      if (!inside) {
        delete openers.current[drawer];
        if (view && !lost && active instanceof view.HTMLElement) openers.current[drawer] = active;
      }
      ownerDocument.querySelector<HTMLElement>(list ? "#c3-room-list-heading" : "#c3-companion [aria-selected=true]")?.focus({ preventScroll: true });
      return;
    }
    // One opened from a menu returns to the menu's button, which holds focus once the menu closes. The drawer's own
    // toggle stands in when that control is gone.
    const opener = openers.current[drawer];
    delete openers.current[drawer];
    // As a popover does, a drawer gives focus back only from inside it or once it is lost: what the drawer led to,
    // such as the composer a mention went to, keeps it.
    if (!inside && !lost) return;
    (elementVisible(opener) ? opener : ownerDocument.getElementById(list ? "c3-rooms-trigger" : "c3-companion-trigger"))?.focus({ preventScroll: true });
    // Returning keyboard focus to the toggle must not preview the list we just closed.
    if (list) closeRoomListPeek();
  }, [moved]);
  // Someone who opens the chat beside the room, or a room in Full, is there to write: the caret goes to the field, as
  // it does after a reply or a file.
  const [writing, write] = useReducer((asked: number) => asked + 1, 0);
  useEffect(() => {
    const field = writing ? shellElement?.querySelector<HTMLElement>("#c3-chat .c3-compose-input textarea") : null;
    if (field && elementVisible(field) && !usesTouchInput(field)) field.focus({ preventScroll: true });
  }, [writing]);
  const showListOverRoom = (open: boolean) => {
    setListOverRoom(open);
    moveFocus("list", open);
  };
  useLayer(roomListCoversRoom, () => showListOverRoom(false), "rooms");
  const toggleRoomList = () => {
    clearPeekTimer();
    setRoomListPeek(false);
    if (!canDockList) {
      closeOverDrawers(ownerDocument);
      showListOverRoom(!listOverRoom);
      return;
    }
    if (minimal) {
      setMinimalListOpen(!minimalPinned);
      return;
    }
    const open = !roomListColumn;
    // The picture's automatic fold only changes the current room.
    setRoomListBeside(open && autoFold ? roomId : null);
    if (autoFold) return;
    setRoomListFolded(!open);
    saveRoomPreferences({ roomListFolded: !open });
  };
  const peekHeld = () => {
    const trigger = ownerDocument?.getElementById("c3-rooms-trigger")?.parentElement;
    return [peekSurface(), trigger].some(element => element && (element.matches(":hover")
      || element.querySelector(`${keyboardFocus}, [aria-haspopup][aria-expanded='true'], [popover]:popover-open:not([role='tooltip'])`)));
  };
  const schedulePeekLeave = () => {
    clearPeekTimer();
    peekTimer.current = setTimeout(() => {
      peekTimer.current = undefined;
      if (!peekHeld()) setRoomListPeek(false);
    }, PEEK_LEAVE_MS);
  };
  // A closing drawer moves its toggle back under a stationary pointer. Only mouse movement
  // starts a hover preview. Keyboard focus still previews immediately.
  const triggerGlimpse = {
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      if (!canPeek || event.pointerType !== "mouse") return;
      if (roomListPeek) return clearPeekTimer();
      if (peekTimer.current !== undefined) return;
      peekTimer.current = setTimeout(() => {
        peekTimer.current = undefined;
        setRoomListPeek(true);
      }, HOVER_ENTER_MS);
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      clearPeekTimer();
      if (!roomListPeek || event.pointerType !== "mouse" || peekHeld()) return;
      schedulePeekLeave();
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (canPeek && event.target.matches(":focus-visible")) {
        clearPeekTimer();
        setRoomListPeek(true);
      }
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget) && !peekHeld()) closeRoomListPeek();
    },
  };
  // Hovering the sidebar body holds an open peek alive without accidentally expanding the Full rail during normal clicks.
  const roomListGlimpse = {
    onPointerEnter: () => {
      clearPeekTimer();
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      if (!roomListPeek || event.pointerType !== "mouse" || peekHeld()) return;
      schedulePeekLeave();
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (roomListPeek && !event.currentTarget.contains(event.relatedTarget) && !peekHeld()) closeRoomListPeek();
    },
  };
  const chatPanel = useRef<HTMLDivElement>(null);
  const panelCoversRoom = phone && companionShown && !panelBelow;
  const conversationHidden = (!overview && !readable) || panelCoversRoom && mainChatOpen || phone && roomListOpen
    || !(mainChatOpen || panelPage === "chat");
  useLayoutEffect(() => {
    if (bar || !mainChatOpen || conversationHidden) return;
    const panel = chatPanel.current, sidebar = roomSidebar.current?.parentElement;
    const input = panel?.querySelector(".c3-compose-input");
    if (!panel || !sidebar || !input) return;
    // The dock is as tall as a composer of one line. What grows above that line, in the input or over it, does not raise it.
    const observer = new ResizeObserver(() => {
      const field = input.getBoundingClientRect(), send = input.lastElementChild!.getBoundingClientRect();
      sidebar.style.setProperty("--chat-dock-height", sidebar.getBoundingClientRect().bottom - send.top + field.bottom - send.bottom + "px");
    });
    observer.observe(input);
    observer.observe(panel);
    observer.observe(sidebar);
    return () => {
      observer.disconnect();
      sidebar.style.removeProperty("--chat-dock-height");
    };
  }, [bar, mainChatOpen, conversationHidden, roomId, sessionId]);

  const panelTabs: RoomPanel[] = chatInPanel ? ["chat", "people"] : ["people"];
  const choosePanel = theaterVisible ? setTheaterPanel : setPagePanel;
  const openPanel = (panel: RoomPanel) => {
    keepRoomListBeside();
    lastPanels.set(roomId, panel);
    if (!phone) return choosePanel(panel);
    setPagePanel(panel);
    // This ends theater too: a phone shows the picture and its chat as the room does.
    closeOverDrawers(ownerDocument);
    setListOverRoom(false);
    moveFocus("panel", true);
  };
  const closePanel = () => {
    if (restored) setRestored(undefined);
    else choosePanel("none");
    if (companionShown) moveFocus("panel", false);
  };
  // On a phone the panel a person opened is a drawer, also turned on its side, while the list or theater covers it and
  // while a reloaded page waits for its room. A panel shown by default is part of the room.
  const handheld = phone || !!ownerDocument?.defaultView && onPhone(ownerDocument.defaultView);
  const panelDrawer = handheld && chosen !== "auto" && chosen !== "none" && (!loaded || roomPanel !== "none") ? chosen : undefined;
  useLayer(!!panelDrawer, closePanel, panelDrawer);
  // Theater's own panel closes before theater does.
  useLayer(theaterVisible && companionShown, closePanel, true);
  const last = lastPanels.get(roomId);
  // The toggle that marks unread chat opens it.
  const restorePanel = last && panelTabs.includes(last) && !(unread && chatInPanel) ? last : panelTabs[0]!;
  const togglePanel = () => {
    if (!companionExpanded) {
      if (!phone && restorePanel === "chat") write();
      return openPanel(restorePanel);
    }
    if (phone) closeOverDrawers(ownerDocument);
    closePanel();
  };
  // Follow the same routes as the buttons.
  const followSwipe = useEffectEvent(({ from, toward }: RoomSwipe) => {
    swiped.current = true;
    if (from === "rooms") {
      if (toward === "left" && roomListOpen) toggleRoomList();
      return;
    }
    if (roomListOpen) return;
    if (from === "panel" && companionShown) {
      const page = panelTabs[panelTabs.indexOf(visibleCompanion as RoomPanel) + (toward === "left" ? 1 : -1)];
      if (page) return openPanel(page);
      // Past its first page a panel over the room goes back the way it came; one below the picture is part of the room.
      if (toward === "left") return;
      if (panelCoversRoom) return closePanel();
    }
    if (toward === "right") toggleRoomList();
    else if (!companionShown) togglePanel();
  });
  useEffect(() => {
    if (!phone || !shellElement) return;
    const listening = new AbortController();
    const pressed = () => { swiped.current = false; };
    for (const type of ["pointerdown", "keydown"]) {
      shellElement.ownerDocument.addEventListener(type, pressed, { capture: true, passive: true, signal: listening.signal });
    }
    const stopSwipes = observeRoomSwipe(shellElement, followSwipe);
    return () => {
      listening.abort();
      stopSwipes();
      swiped.current = false;
    };
  }, [phone, shellElement]);

  return {
    /** The workspace's element, measured for its form, and the arrangement it states for the room's styles. */
    shell: {
      ref: shellRef,
      onFocus: (event: FocusEvent<HTMLElement>) => {
        if (event.target.matches("#c3-chat-panel .c3-compose-input textarea")) setEditingChat(true);
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        // Keep chat through an in-panel press: Send takes focus before the form submits.
        if (editingChat && (chatFits || !event.target.closest("#c3-companion")?.contains(event.relatedTarget))) setEditingChat(false);
      },
      "data-sidebars": phone ? "phone" : roomListRail ? "rail" : "list",
      "data-layout-motion": layoutMotion,
      "data-room-list-peek": roomListPeek || undefined,
      "data-sidebar-rail": sidebarRail,
      "data-minimal": minimal || undefined,
      "data-personal-bar": personalBar || undefined,
      "data-main-chat": mainChatOpen || undefined,
      "data-room-list-open": roomListOpen || undefined,
      "data-room-list-drawer": !canDockList || undefined,
      "data-overview": overview || undefined,
      "data-theater": theaterVisible || undefined,
      "data-companion": visibleCompanion,
      "data-panel-below": panelBelow && panelPage !== "none" || undefined,
    },
    form: { phone, minimal, bar },
    roomList: {
      open: roomListOpen, coversRoom: roomListCoversRoom, scrim: roomListScrim, expanded: roomListExpanded,
      compact: roomListCompact, brief: roomListBrief, hidden: roomListHidden, triggerGlimpse, glimpse: roomListGlimpse, sidebar: roomSidebar,
    },
    companion: {
      canDockHead: canDockList, head: companionHead, displayed: visibleCompanion, page: panelPage, shown: companionShown, expanded: companionExpanded, restorePanel, tabs: panelTabs, mainChatOpen, chatInPanel, connectionsAvailable,
      coversRoom: panelCoversRoom, conversationHidden, panel: chatPanel,
    },
    actions: { toggleRoomList, closeRoomListPeek, switchLayout, openPanel, closePanel, togglePanel, setCompanion, write },
  };
}

/** What the workspace's arrangement tells the regions that render it. */
export type WorkspaceLayout = ReturnType<typeof useWorkspaceLayout>;
