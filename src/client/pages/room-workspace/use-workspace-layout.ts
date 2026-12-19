import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent } from "react";
import type { RoomPanel, useRoomPane } from "../../channel/use-room-pane";
import { readRoomPreferences, saveRoomPreferences, type RoomLayout } from "../../lib/room-preferences";
import { useElementLayout } from "../../lib/use-element-size";
import { workspaceLayout } from "../../lib/workspace-metrics";
import { observeRoomSwipe, type RoomSwipe } from "./room-swipe";
import { motionDuration } from "../../ui/animation";
import { useLayer } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { elementVisible } from "../../ui/element-visible";

/** What the room's side panel shows: "auto" follows the pictures and the width until the person chooses; "none" is
    their own closing. */
export type Companion = "auto" | "none" | RoomPanel;

/** The room workspace's arrangement: its form from its width, the room list and the side panel. The phone's drawers
    live in the browser's history (`useRoomPane`) so Back closes them; the side panel and the list's openings belong to
    this page, and the list's fold is the person's saved preference. Crossing the phone width carries what is open
    into the other form's equivalent. */
export function useWorkspaceLayout({ layout, onLayoutChange, identity, roomId, overview, loaded, readable, pictureCount, roomToolOpen,
  theaterVisible, sessionId, pane }: {
  layout: RoomLayout;
  onLayoutChange(value: RoomLayout): void;
  /** The lifetime key of the person in this channel. */
  identity: string;
  roomId: string;
  overview: boolean;
  /** The channel's state has arrived, so the room on screen is known. */
  loaded: boolean;
  /** The room on screen admits this person. */
  readable: boolean;
  /** Pictures, capture preparations and OBS shares waiting for their first picture on this room's stage. */
  pictureCount: number;
  /** The room tool holds the conversation in a panel of its own. */
  roomToolOpen: boolean;
  theaterVisible: boolean;
  sessionId: string | null;
  pane: ReturnType<typeof useRoomPane>;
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
  const { pane: mobilePane, navigate: setMobilePane, layerOpen } = pane;
  const minimal = layout === "minimal";
  const bar = phone || minimal;
  const [companion, setCompanion] = useState<Companion>("auto");
  // The panel each room showed last, reopened by the panel's toggle.
  const lastPanels = useMemo(() => new Map<string, RoomPanel>(), [identity]);
  const [roomListFolded, setRoomListFolded] = useState(() => readRoomPreferences("roomListFolded"));
  // Where the list is a column, the room it was opened in beside a picture.
  const [roomListBeside, setRoomListBeside] = useState<string | null>(null);
  // Minimal's list on a wide window: a concealed rail, glimpsed while the pointer or focus is on it, or open.
  const [minimalList, setMinimalList] = useState<"closed" | "peek" | "open">("closed");
  const [layoutMotion, setLayoutMotion] = useState<"to-minimal" | "to-minimal-rail" | "to-full">();
  // A phone's room list takes the place of an open panel; closing it in the same room brings the panel back.
  const [panelUnderList, setPanelUnderList] = useState<{ roomId: string; panel: RoomPanel } | null>(null);
  // Explicitly selecting a room supersedes the covered panel even if chat opens in the main area of the same room.
  const selectRoomCompanion = (value: "auto" | "chat") => {
    setPanelUnderList(null);
    setCompanion(value);
  };
  // Changes no control was pressed for leave focus where it is: a panel's return under a closing room list, and every
  // change after a swipe until the next press or key, since a touch has no place for focus to keep and moving it would
  // only draw its ring.
  const returningPanel = useRef<RoomPanel | null>(null);
  const swiped = useRef(false);

  const hasPictures = pictureCount > 0;
  const connectionsAvailable = !overview && readable;
  const mainChatOpen = connectionsAvailable && !hasPictures && !minimal && !roomToolOpen;
  const chatInPanel = connectionsAvailable && !mainChatOpen && !roomToolOpen;
  // A phone shows the panel below its pictures while both stay usable; otherwise the panel covers the room when opened.
  const panelBelow = phone && hasPictures && workspace.panelFitsBelowPicture;
  // When the keyboard or rotation leaves less space, keep the active composer in place without opening a drawer or moving focus.
  const [editingChat, setEditingChat] = useState(false);
  const chatFits = phone ? pictureCount === 1 && panelBelow : workspace.picturesFitWithChat;
  const showChat = chatFits || (pictureCount === 1 && editingChat);
  const defaultCompanion = !minimal && chatInPanel && showChat ? "chat" : "none";
  const drawer = mobilePane === "room" || mobilePane === "rooms" ? undefined : mobilePane;
  const requested = (phone && drawer) || (companion === "auto" ? defaultCompanion : companion);
  const visibleCompanion = overview || (phone && mobilePane === "rooms")
    || (requested === "chat" && !chatInPanel) || (requested === "connections" && !connectionsAvailable)
    ? "none" : requested;
  const companionShown = visibleCompanion !== "none";
  // Hiding a focused panel may skip blur. Its previous editor cannot keep a later panel open.
  if (editingChat && visibleCompanion !== "chat") setEditingChat(false);
  const connectionsOpen = visibleCompanion === "connections";
  // Beside a picture the room list counts the companion's column only while the companion takes it.
  const roomListForced = phone || !workspace.roomListFits || (hasPictures
    && !(companionShown ? workspace.picturesFitWithRoomListAndCompanion : workspace.picturesFitWithRoomList));
  const minimalDesktop = minimal && !phone;
  const minimalRoomListOpen = minimalList === "open";
  if (!minimalDesktop && minimalRoomListOpen) setMinimalList("closed");
  // That fold is the layout's own. Where the list is a column, one the person opens stays one beside the picture and
  // the companion, as Minimal's pinned list does, until they fold it: neither side covers the picture or closes the other.
  // The opening belongs to the room it was made in; another room keeps its own fold.
  const roomListDocked = !phone && workspace.roomListFits && !minimalDesktop;
  const roomListBesidePicture = roomListDocked && !!roomId && roomListBeside === roomId;
  const roomListRail = !phone && !roomListBesidePicture && (roomListForced || (minimalDesktop ? !minimalRoomListOpen : roomListFolded));
  const roomListOpen = minimalDesktop ? minimalRoomListOpen : roomListForced && mobilePane === "rooms";
  const roomListCoversRoom = roomListOpen && !minimalDesktop;
  const roomListScrim = roomListCoversRoom && !phone;
  const roomListExpanded = roomListBesidePicture || (roomListForced || minimalDesktop ? roomListOpen : !roomListFolded);
  // Opening a pane beside a picture keeps a list that is on screen, as opening the list keeps an open pane.
  const keepRoomListBeside = () => { if (roomListDocked && roomListExpanded && hasPictures) setRoomListBeside(roomId); };
  const minimalRail = minimal && roomListRail && !roomListOpen;
  if (!minimalRail && minimalList === "peek") setMinimalList("closed");
  const roomListPeek = minimalList === "peek";
  const roomListCompact = roomListRail && !roomListOpen;
  const roomListHidden = minimalRail && !roomListPeek;
  const roomSidebar = useRef<HTMLElement>(null);
  if (layoutMotion && (phone || (layoutMotion !== "to-full" && (roomListPeek || roomListOpen)))) setLayoutMotion(undefined);
  const switchLayout = (value: RoomLayout) => {
    if (value === layout) return onLayoutChange(value);
    const sidebar = roomSidebar.current;
    const view = sidebar?.ownerDocument.defaultView;
    const animated = !phone && Boolean(sidebar && view && typeof view.getComputedStyle === "function"
      && !sidebar.closest?.("[data-comic-reduced-motion]")
      && motionDuration(sidebar, "surface") > 0);
    setLayoutMotion(animated
      ? (value === "minimal" ? (roomListExpanded ? "to-minimal" : "to-minimal-rail") : "to-full")
      : undefined);
    onLayoutChange(value);
  };
  useLayoutEffect(() => {
    if (!layoutMotion) return;
    const target = layoutMotion === "to-full"
      ? roomSidebar.current?.parentElement
      : roomSidebar.current?.querySelector<HTMLElement>(".c3-room-list-surface");
    if (!target) { setLayoutMotion(undefined); return; }
    let current = true;
    const finish = () => { if (current) setLayoutMotion(undefined); };
    const animations = target.getAnimations?.() ?? [];
    if (!animations.length) finish();
    else void Promise.allSettled(animations.map(animation => animation.finished)).then(finish);
    return () => { current = false; };
  }, [layoutMotion, layout, phone]);
  useLayer(roomListPeek || (minimalDesktop && minimalRoomListOpen), () => {
    if (roomSidebar.current?.contains(ownerDocument?.activeElement ?? null)) ownerDocument?.getElementById("c3-rooms-trigger")?.focus();
    setMinimalList("closed");
  });
  const toggleRoomList = () => {
    if (minimalDesktop) {
      setMinimalList(minimalRoomListOpen ? "closed" : "open");
      return;
    }
    if (roomListForced && !roomListDocked) {
      if (!roomListOpen && drawer) setPanelUnderList({ roomId, panel: drawer });
      setMobilePane(roomListOpen ? "room" : "rooms");
      return;
    }
    const open = !roomListExpanded;
    // Beside a picture the fold is the layout's, not the person's preference: opening there lasts while this room is open.
    setRoomListBeside(open && roomListForced ? roomId : null);
    if (roomListForced) return;
    setRoomListFolded(!open);
    saveRoomPreferences({ roomListFolded: !open });
  };
  // Minimal's concealed rail shows while a mouse rests on it or keyboard focus is inside it.
  const roomListGlimpse = {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => { if (minimalRail && event.pointerType === "mouse") setMinimalList("peek"); },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      if (!event.currentTarget.querySelector(":focus-visible")) setMinimalList(current => current === "peek" ? "closed" : current);
    },
    onFocus: (event: FocusEvent<HTMLElement>) => { if (minimalRail && event.target.matches(":focus-visible")) setMinimalList("peek"); },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(":hover")) setMinimalList(current => current === "peek" ? "closed" : current);
    },
  };
  useEffect(() => {
    // Resize the workspace underneath a dialog without navigating out of its current page.
    if (layerOpen) return;
    // Crossing the phone width carries what is open into the other form. A list drawer the window widened under
    // becomes the column the list is there, a drawer becomes the side panel and a chosen side panel a drawer.
    // A drawer whose panel has nothing to show closes.
    if (roomListDocked && roomListForced && mobilePane === "rooms") {
      setRoomListBeside(roomId);
      setMobilePane("room");
    } else if ((!roomListForced || minimalDesktop) && mobilePane === "rooms") setMobilePane("room");
    else if (drawer && !phone) {
      setCompanion(drawer);
      setMobilePane("room");
    } else if (phone && drawer && !companionShown && loaded) setMobilePane("room");
    else if (phone && mobilePane === "room" && companion !== "auto" && companionShown) {
      setMobilePane(visibleCompanion);
      setCompanion("none");
    } else if (mobilePane === "room" && panelUnderList) {
      setPanelUnderList(null);
      if (phone && panelUnderList.roomId === roomId) {
        returningPanel.current = panelUnderList.panel;
        setMobilePane(panelUnderList.panel);
      }
    }
  }, [roomListForced, roomListDocked, roomId, minimalDesktop, phone, mobilePane, drawer, companion, visibleCompanion, companionShown, loaded, setMobilePane, layerOpen, panelUnderList]);

  const chatPanel = useRef<HTMLDivElement>(null);
  const panelCoversRoom = phone && companionShown && !panelBelow;
  const conversationHidden = (!overview && !readable) || (!roomToolOpen &&
    (theaterVisible || panelCoversRoom && mainChatOpen || phone && roomListOpen || !(mainChatOpen || visibleCompanion === "chat")));
  useLayoutEffect(() => {
    if (bar || !mainChatOpen || conversationHidden) return;
    const panel = chatPanel.current, sidebar = roomSidebar.current?.parentElement;
    const input = panel?.querySelector(".c3-compose-input");
    if (!panel || !sidebar || !input) return;
    // Reply and file notices sit above the input and should not raise the personal dock.
    const observer = new ResizeObserver(() => {
      sidebar.style.setProperty("--chat-dock-height", sidebar.getBoundingClientRect().bottom - input.getBoundingClientRect().top + "px");
    });
    observer.observe(input);
    observer.observe(panel);
    observer.observe(sidebar);
    return () => {
      observer.disconnect();
      sidebar.style.removeProperty("--chat-dock-height");
    };
  }, [bar, mainChatOpen, conversationHidden, roomId, sessionId]);
  // Closing a drawer returns focus to the control that opened it, as a dialog does: one opened from a menu returns to
  // the menu's button, which holds focus once the menu closes. The drawer's own toggle stands in when that control is
  // gone. A panel's drawer that a wider window turns into its column stays open, so focus stays where it is.
  // A page that loads with a pane open, as a reload does, has changed nothing, so focus starts where the page puts it.
  const previousDrawer = useRef(mobilePane);
  const drawerOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const previous = previousDrawer.current;
    if (previous === mobilePane) return;
    previousDrawer.current = mobilePane;
    let quiet = swiped.current;
    if (mobilePane !== "room") {
      // The return is the next panel the panes come to.
      quiet ||= returningPanel.current === mobilePane;
      returningPanel.current = null;
    }
    if (quiet) drawerOpener.current = null;
    if (!ownerDocument || quiet) return;
    if (mobilePane === "room") {
      const opener = drawerOpener.current;
      drawerOpener.current = null;
      if (phone || previous === "rooms") {
        // As a popover does, a drawer gives focus back only from inside it or once it is lost: what the drawer led to,
        // such as the composer a mention went to, keeps it.
        const active = ownerDocument.activeElement;
        const drawer = ownerDocument.getElementById(previous === "rooms" ? "c3-room-list" : "c3-companion");
        if (active && active !== ownerDocument.body && !drawer?.contains(active)) return;
        const toggle = ownerDocument.getElementById(previous === "rooms" ? "c3-rooms-trigger" : "c3-companion-trigger");
        (elementVisible(opener) ? opener : toggle)?.focus({ preventScroll: true });
      }
      return;
    }
    if (previous === "room") {
      const active = ownerDocument.activeElement, view = ownerDocument.defaultView;
      drawerOpener.current = view && active instanceof view.HTMLElement && active !== ownerDocument.body ? active : null;
    }
    const target = mobilePane === "rooms" ? "#c3-room-list-heading" : "#c3-companion [aria-selected=true]";
    ownerDocument.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  }, [mobilePane, phone, ownerDocument]);

  const panelTabs: RoomPanel[] = chatInPanel ? ["chat", "people", "connections"] : connectionsAvailable ? ["people", "connections"] : ["people"];
  const openPanel = (panel: RoomPanel) => {
    keepRoomListBeside();
    lastPanels.set(roomId, panel);
    if (phone) {
      setCompanion("none");
      setMobilePane(panel);
    } else setCompanion(panel);
  };
  const closePanel = () => {
    setCompanion("none");
    if (drawer) setMobilePane("room");
    else ownerDocument?.getElementById("c3-companion-trigger")?.focus({ preventScroll: true });
  };
  const togglePanel = () => {
    if (companionShown) return closePanel();
    const last = lastPanels.get(roomId);
    openPanel(last && panelTabs.includes(last) ? last : panelTabs[0]!);
  };
  // Follow the same routes as the buttons. The overview has a room list but no room panel.
  const followSwipe = useEffectEvent(({ from, toward }: RoomSwipe) => {
    if (overview && from === "room" && toward === "left") return;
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
    if (!phone || !shellElement || layerOpen) return;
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
  }, [phone, shellElement, layerOpen]);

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
      "data-pane": mobilePane,
      "data-sidebars": phone ? "phone" : roomListRail ? "rail" : "list",
      "data-layout-motion": layoutMotion,
      "data-room-list-peek": roomListPeek || undefined,
      "data-minimal": minimal || undefined,
      "data-main-chat": mainChatOpen && readable || undefined,
      "data-room-list-open": roomListOpen || undefined,
      "data-overview": overview || undefined,
      "data-companion": visibleCompanion,
      "data-panel-below": panelBelow && companionShown || undefined,
    },
    form: { phone, minimal, bar },
    roomList: {
      open: roomListOpen, coversRoom: roomListCoversRoom, scrim: roomListScrim, expanded: roomListExpanded,
      compact: roomListCompact, hidden: roomListHidden, glimpse: roomListGlimpse, sidebar: roomSidebar,
    },
    companion: {
      displayed: visibleCompanion, shown: companionShown, tabs: panelTabs, drawer, mainChatOpen, chatInPanel, connectionsAvailable,
      connectionsOpen, coversRoom: panelCoversRoom, conversationHidden, panel: chatPanel,
    },
    actions: { toggleRoomList, switchLayout, openPanel, closePanel, togglePanel, setCompanion: selectRoomCompanion },
  };
}

/** What the workspace's arrangement tells the regions that render it. */
export type WorkspaceLayout = ReturnType<typeof useWorkspaceLayout>;
