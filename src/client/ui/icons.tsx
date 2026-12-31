// Hand-drawn flat icon set for the living-room UI. Stroke icons use
// currentColor; solid icons are filled. Bodies are real JSX
// children (never dangerouslySetInnerHTML — React re-sets innerHTML on every
// render pass, which would restart the draw-in animation on unrelated state
// changes; reconciled children stay put, so the draw only replays on a true
// icon swap). pathLength={1} normalizes each shape; optional stroke phases
// define semantic pen order within the same shared animation duration.
// Meanings are shared across controls, comics and text placeholders; see
// docs/standards/visual-language.md#symbol-reference before adding a symbol.
import { Children, cloneElement, useEffect, useRef, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { bindSvgReplayOnPointerEnter } from "./animation";
import windowControls from "./window-controls.json";

type GlyphDefinition = { body: ReactElement<{ children: ReactNode }>; solid?: boolean; phases?: number[] };

const fileOutline = <path pathLength={1} d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6" />;

const PATHS = {
  qr: { body: (<><path pathLength={1} d="M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM15 15h3v3h3v3h-6zM12 3v3m0 6h6m3 0v3M3 12h6m3 3v6" /></>) },
  book: { body: (<><path pathLength={1} d="M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 3-2 7-2 10-1V4c-3-1-7-1-10 1Zm0 0v15M5 8h4m-4 4h4m6-4h4m-4 4h4"/></>) },
  help: { body: (<><circle pathLength={1} cx="12" cy="12" r="9"/><path pathLength={1} d="M9.5 8.5a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4M12 16.5h.01"/></>) },
  fitContain: { body: (<><rect pathLength={1} x="2" y="3" width="20" height="18" rx="2"/><path pathLength={1} d="M2 7h20M2 17h20m-15-5h10"/></>) },
  fitCover: { body: (<><rect pathLength={1} x="2" y="3" width="20" height="18" rx="2"/><path pathLength={1} d="M7 3v18M17 3v18m-7-9h4"/></>) },
  fitStretch: { body: (<><rect pathLength={1} x="2" y="3" width="20" height="18" rx="2"/><path pathLength={1} d="M6 12h12M9 9l-3 3 3 3m6-6 3 3-3 3"/></>) },
  rotatePicture: { body: (<><rect pathLength={1} x="3" y="11" width="13" height="9" rx="2"/><path pathLength={1} d="M6 7a8 8 0 0 1 15 2m-4-3 4 3 1-5"/></>) },
  keyboard: { body: (<><rect pathLength={1} x="2" y="5" width="20" height="14" rx="3"/><path pathLength={1} d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M7 16h10"/></>) },
  mouse: { body: (<><rect pathLength={1} x="6" y="2" width="12" height="20" rx="6"/><path pathLength={1} d="M12 2v7M6 10h12"/></>) },
  mouseLock: { body: (<><path pathLength={1} d="M9 20h-.5A5.5 5.5 0 0 1 3 14.5v-7a5.5 5.5 0 0 1 11 0M8.5 2v6.5M3 9.5h8"/><path pathLength={1} d="M14 15v-1.5a3 3 0 0 1 6 0V15"/><rect pathLength={1} x="12" y="15" width="10" height="7" rx="1.5"/></>) },
  star: { body: <path pathLength={1} d="m12 3 2.8 5.7 6.3.9-4.5 4.4 1.1 6.3-5.7-3-5.7 3 1.1-6.3L3.1 9.6l6.3-.9Z" /> },
  starFilled: { solid: true, body: <path pathLength={1} d="m12 3 2.8 5.7 6.3.9-4.5 4.4 1.1 6.3-5.7-3-5.7 3 1.1-6.3L3.1 9.6l6.3-.9Z" /> },
  search: { body: (<><circle pathLength={1} cx="11" cy="11" r="7"/><path pathLength={1} d="m16 16 5 5"/></>) },
  pin: { body: (<><path pathLength={1} d="m14 3 7 7-3 1-4 5-1 4-9-9 4-1 5-4 1-3Z"/><path pathLength={1} d="m8.5 15.5-6 6"/></>) },
  opacity: { body: (<><circle pathLength={1} cx="12" cy="12" r="9"/><path pathLength={1} d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" opacity=".4"/></>) },
  danmaku: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="16" rx="4"/><path pathLength={1} d="M7 9h7M11 14h6m-3-2 3 2-3 2"/></>) },
  chat: { body: (<><path pathLength={1} d="M9 19 4 22v-5a5 5 0 0 1-2-4V9a6 6 0 0 1 6-6h8a6 6 0 0 1 6 6v4a6 6 0 0 1-6 6Z"/><path pathLength={1} d="M7 9h10M7 13h6"/></>) },
  smile: { body: (<><circle pathLength={1} cx="12" cy="12" r="9"/><path pathLength={1} d="M8 14c1 4 7 4 8 0M8 8.5v1M16 8.5v1"/></>) },
  send: { body: (<><path pathLength={1} d="m3.5 10.5 16-7a.8.8 0 0 1 1 1l-6.8 16a.8.8 0 0 1-1.5 0L10 14l-6.5-2a.8.8 0 0 1 0-1.5ZM10 14 20 4"/></>) },
  folder: { body: (<>{windowControls.icons.folder.map((path, index) => <path key={index} pathLength={1} d={path}/>)}</>) },
  camera: { body: (<>{windowControls.icons.camera.map((path, index) => <path key={index} pathLength={1} d={path}/>)}</>) },
  microphone: { phases: [0, 1], body: (<>{windowControls.icons.microphone.map((path, index) => <path key={index} pathLength={1} d={path}/>)}</>) },
  microphoneOff: { phases: [0, 1, 2], body: (<><path pathLength={1} d="M9 5a3 3 0 0 1 6 0v5m0 4a3 3 0 0 1-6-2V9"/><path pathLength={1} d="M5 10v2a7 7 0 0 0 12 5m2-5v-2M12 19v3m-4 0h8"/><path pathLength={1} d="M3 3l18 18"/></>) },
  headphones: { phases: [0, 1, 1], body: (<><path pathLength={1} d="M3 16v-4a9 9 0 0 1 18 0v4"/><path pathLength={1} d="M3 14a2 2 0 0 1 2-2h1.5a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3Z"/><path pathLength={1} d="M21 14a2 2 0 0 0-2-2h-1.5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h.5a3 3 0 0 0 3-3Z"/></>) },
  headphonesOff: { phases: [0, 1, 1, 2], body: (<><path pathLength={1} d="M3 14v-2c0-2 .6-3.8 1.7-5.3M9 3.5A9 9 0 0 1 21 12v3"/><rect pathLength={1} x="3" y="12" width="5" height="9" rx="2"/><path pathLength={1} d="M16 16v3a2 2 0 0 0 2 2h1m2-4v-3a2 2 0 0 0-2-2h-1"/><path pathLength={1} d="M3 3l18 18"/></>) },
  music: { body: (<><path pathLength={1} d="M9 17V6l11-3v11M9 9.5l11-3"/><circle pathLength={1} cx="6.5" cy="17" r="2.5"/><circle pathLength={1} cx="17.5" cy="14" r="2.5"/></>) },
  couch: { body: (<><path pathLength={1} d="M5 12V8a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v4M6 19v2m12-2v2"/><path pathLength={1} d="M5 15h14v-3a2 2 0 0 1 4 0v5a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2v-5a2 2 0 0 1 4 0Z"/></>) },
  gamepad: { body: (<><path pathLength={1} d="M8 7h8c3 0 4 2 5 6l1 5c.3 2-2 3-3.5 1.5L16 17H8l-2.5 2.5C4 21 1.7 20 2 18l1-5c1-4 2-6 5-6Z"/><path pathLength={1} d="M6 12h4m-2-2v4m8-3h.01M18 14h.01"/></>) },
  save: { body: (<><path pathLength={1} d="M5 3h12l4 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path pathLength={1} d="M7 3v6h9V3M7 21v-7h10v7"/></>) },
  popcorn: { body: (<><path pathLength={1} d="M5 9c-3-3 0-6 3-5 0-4 6-4 7-1 4-1 7 3 4 6M5 9h14l-2 12H7Z"/><path pathLength={1} d="m9 12 1 6m5-6-1 6"/></>) },
  clapperboard: { body: (<><path pathLength={1} d="m3 9-1-5 19-3 1 5ZM3 10h19v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path pathLength={1} d="m7 3 3 4m4-5 3 4"/></>) },
  heart: { body: (<><path pathLength={1} d="M12 21 3.6 12.6C-2 7 5.5.5 12 7 18.5.5 26 7 20.4 12.6Z"/></>) },
  plus: { body: <path pathLength={1} d="M12 5v14M5 12h14" /> },
  copy: { body: (<><rect pathLength={1} x="9" y="9" width="12" height="12" rx="2"/><path pathLength={1} d="M5 15V5a2 2 0 0 1 2-2h10"/></>) },
  check: { body: (<><path pathLength={1} d="M4 12.5 9.5 18 20 6.5"/></>) },
  refresh: { phases: [0, 1, 0, 1], body: (<><path pathLength={1} d="M3 12a9 9 0 0 1 9-9 9.7 9.7 0 0 1 6.7 2.7L21 8"/><path pathLength={1} d="M21 3v5h-5"/><path pathLength={1} d="M21 12a9 9 0 0 1-9 9 9.7 9.7 0 0 1-6.7-2.7L3 16"/><path pathLength={1} d="M8 16H3v5"/></>) },
  trash: { phases: [0, 1, 1], body: (<><path pathLength={1} d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path pathLength={1} d="m6 7 1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path pathLength={1} d="M10 11v6m4-6v6"/></>) },
  x: { phases: [0, 1], body: (<>{windowControls.icons.close.map((path, index) => <path key={index} pathLength={1} d={path}/>)}</>) },
  eye: { body: (<><path pathLength={1} d="M2 12s3.4-7 10-7 10 7 10 7-3.4 7-10 7S2 12 2 12Z"/><circle pathLength={1} cx="12" cy="12" r="3.25" fill="currentColor" stroke="none"/></>) },
  eyeOff: { body: (<><path pathLength={1} d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19M6.61 6.61A13.5 13.5 0 0 0 2 12s3 8 10 8a9.74 9.74 0 0 0 5.39-1.61"/><path pathLength={1} d="m2 2 20 20"/><path pathLength={1} d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/></>) },
  play: { solid: true, body: (<><path pathLength={1} d="M7 4.8v14.4a1 1 0 0 0 1.52.86l11.4-7.2a1 1 0 0 0 0-1.72L8.52 3.94A1 1 0 0 0 7 4.8Z"/></>) },
  pause: { solid: true, body: (<><rect pathLength={1} x="6" y="4" width="4.2" height="16" rx="1.2"/><rect pathLength={1} x="13.8" y="4" width="4.2" height="16" rx="1.2"/></>) },
  stop: { solid: true, body: (<><rect pathLength={1} x="6" y="6" width="12" height="12" rx="2"/></>) },
  share: { phases: [0, 1, 0], body: (<><rect pathLength={1} x="2" y="4" width="20" height="13" rx="2"/><path pathLength={1} d="M12 17v-7m0 0-3 3m3-3 3 3"/><path pathLength={1} d="M8 21h8"/></>) },
  switchSource: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="14" rx="2"/><path pathLength={1} d="M7 9h9m0 0-2.5-2.5M16 9l-2.5 2.5M17 13H8m0 0 2.5-2.5M8 13l2.5 2.5"/><path pathLength={1} d="M8 22h8M12 18v4"/></>) },
  users: { body: (<><circle pathLength={1} cx="9" cy="7.5" r="3.5"/><path pathLength={1} d="M2.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1M16 4.5a3.5 3.5 0 0 1 0 6.8M18 14a5 5 0 0 1 3.5 4.8V20"/></>) },
  network: { body: (<><rect pathLength={1} x="9" y="2" width="6" height="6" rx="1.5"/><rect pathLength={1} x="2" y="16" width="6" height="6" rx="1.5"/><rect pathLength={1} x="16" y="16" width="6" height="6" rx="1.5"/><path pathLength={1} d="M12 8v3.5M12 11.5 5.5 16M12 11.5l6.5 4.5"/></>) },
  chevron: { body: (<><path pathLength={1} d="m6 9 6 6 6-6"/></>) },
  grip: { body: (<><path pathLength={1} d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01" strokeWidth="3"/></>) },
  loader: { body: (<><path pathLength={1} d="M21 12a9 9 0 1 1-6.22-8.56"/></>) },
  alert: { body: (<><path pathLength={1} d="M12 3.5 2.8 19.5a1 1 0 0 0 .87 1.5h16.66a1 1 0 0 0 .87-1.5L12 3.5Z"/><path pathLength={1} d="M12 10v4.5"/><path pathLength={1} d="M12 17.8h.01"/></>) },
  barsOff: { body: (<><rect pathLength={1} x="3" y="14" width="5" height="7" rx="1.5" fill="currentColor" stroke="none" opacity="0.28"/><rect pathLength={1} x="9.5" y="9" width="5" height="12" rx="1.5" fill="currentColor" stroke="none" opacity="0.28"/><rect pathLength={1} x="16" y="4" width="5" height="17" rx="1.5" fill="currentColor" stroke="none" opacity="0.28"/><path pathLength={1} d="M3 3l18 18"/></>) },
  moon: { body: (<><path pathLength={1} d="M20.2 14.2A8.5 8.5 0 1 1 9.8 3.8a7 7 0 1 0 10.4 10.4Z"/></>) },
  pencil: { body: (<><path pathLength={1} d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3Z"/></>) },
  link: { body: (<><path pathLength={1} d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path pathLength={1} d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></>) },
  linkOff: { body: (<><path pathLength={1} d="M10 13a5 5 0 0 0 7.54.54l1.1-1.1M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/><path pathLength={1} d="m3 3 18 18"/></>) },
  arrowRight: { phases: [0, 1], body: (<><path pathLength={1} d="M4 12h16"/><path pathLength={1} d="m13.5 5.5 6.5 6.5-6.5 6.5"/></>) },
  arrowLeft: { phases: [0, 1], body: (<><path pathLength={1} d="M20 12H4"/><path pathLength={1} d="m10.5 5.5-6.5 6.5 6.5 6.5"/></>) },
  reply: { phases: [0, 1], body: (<><path pathLength={1} d="M20 19v-1a7 7 0 0 0-7-7H3"/><path pathLength={1} d="m9 5-6 6 6 6"/></>) },
  arrowUp: { phases: [0, 1], body: (<><path pathLength={1} d="M12 20V4"/><path pathLength={1} d="m5.5 10.5 6.5-6.5 6.5 6.5"/></>) },
  arrowDown: { phases: [0, 1], body: (<><path pathLength={1} d="M12 4v16"/><path pathLength={1} d="m5.5 13.5 6.5 6.5 6.5-6.5"/></>) },
  fileUp: { body: (<>{fileOutline}<path pathLength={1} d="M12 18v-7m-3 3 3-3 3 3"/></>) },
  fileDown: { body: (<>{fileOutline}<path pathLength={1} d="M12 11v7m-3-3 3 3 3-3"/></>) },
  fileTransfer: { body: (<>{fileOutline}<path pathLength={1} d="M9 18v-7m-2 2 2-2 2 2m4-2v7m-2-2 2 2 2-2"/></>) },
  key: { phases: [0, 1, 2, 2], body: (<><circle pathLength={1} cx="7.5" cy="15.5" r="4.5"/><path pathLength={1} d="m11 12.5 9.5-9.5"/><path pathLength={1} d="m14.5 6 3 3"/><path pathLength={1} d="m17.5 3 3 3"/></>) },
  globe: { body: (<><circle pathLength={1} cx="12" cy="12" r="9"/><path pathLength={1} d="M3 12h18"/><path pathLength={1} d="M12 3c2.5 2.6 3.9 5.6 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.6-3.9-9S9.5 5.6 12 3Z"/></>) },
  lock: { body: (<><rect pathLength={1} x="4" y="11" width="16" height="10" rx="2"/><path pathLength={1} d="M8 11V7a4 4 0 0 1 8 0v4"/></>) },
  bars: { body: (<><rect pathLength={1} x="3" y="14" width="5" height="7" rx="1.5" fill="currentColor" stroke="none"/><rect pathLength={1} x="9.5" y="9" width="5" height="12" rx="1.5" fill="currentColor" stroke="none"/><rect pathLength={1} x="16" y="4" width="5" height="17" rx="1.5" fill="currentColor" stroke="none"/></>) },
  server: { body: (<><rect pathLength={1} x="3" y="4" width="18" height="7" rx="2"/><rect pathLength={1} x="3" y="13" width="18" height="7" rx="2"/><path pathLength={1} d="M7 7.5h.01M7 16.5h.01"/></>) },
  tv: { body: (<>{windowControls.icons.tv.map((path, index) => <path key={index} pathLength={1} d={path}/>)}</>) },
  signOut: { body: (<><path pathLength={1} d="M11 3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h5"/><path pathLength={1} d="M10 12h11m-5-5 5 5-5 5"/></>) },
  door: { body: (<><path pathLength={1} d="M4 21V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v16"/><path pathLength={1} d="M2 21h20"/><path pathLength={1} d="M12.5 12h.01"/></>) },
  gauge: { body: (<><path pathLength={1} d="M5 19a10 10 0 1 1 14 0ZM12 6v1M6.5 9.5l.7.7M17 9l-5 5"/><circle pathLength={1} cx="12" cy="14" r="1.4" fill="currentColor"/></>) },
  expand: { body: (<><path pathLength={1} d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></>) },
  contract: { body: (<><path pathLength={1} d="M8 3v5H3m13-5v5h5M8 21v-5H3m13 5v-5h5"/></>) },
  pip: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="16" rx="2"/><rect pathLength={1} x="12" y="12" width="7" height="5" rx="1"/><path pathLength={1} d="m6 8 3 3M6 11h3V8"/></>) },
  pipExit: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="16" rx="2"/><rect pathLength={1} x="12" y="12" width="7" height="5" rx="1"/><path pathLength={1} d="m9 11-3-3m0 3V8h3"/></>) },
  window: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="16" rx="2"/><path pathLength={1} d="M2 9h20M6 6.5h.01M9 6.5h.01"/></>) },
  display: { body: (<><rect pathLength={1} x="2" y="3" width="20" height="14" rx="2"/><path pathLength={1} d="M12 17v4m-4 0h8"/></>) },
  frames: { body: (<><rect pathLength={1} x="8" y="8" width="13" height="12" rx="2"/><path pathLength={1} d="M16 4H5a2 2 0 0 0-2 2v10M12 11l5 3-5 3Z"/></>) },
  screenGrid: { body: (<><rect pathLength={1} x="3" y="3" width="7" height="7" rx="1.5"/><rect pathLength={1} x="14" y="3" width="7" height="7" rx="1.5"/><rect pathLength={1} x="3" y="14" width="7" height="7" rx="1.5"/><rect pathLength={1} x="14" y="14" width="7" height="7" rx="1.5"/></>) },
  screenFocus: { phases: [0, 1, 1], body: (<><rect pathLength={1} x="3" y="3" width="18" height="12" rx="2"/><rect pathLength={1} x="3" y="18" width="7" height="3" rx="1"/><rect pathLength={1} x="14" y="18" width="7" height="3" rx="1"/></>) },
  sidebar: { phases: [0, 1], body: (<><rect pathLength={1} x="2.5" y="3.5" width="19" height="17" rx="3.25"/><path pathLength={1} d="M9 4v16M5.8 8h.01m0 4h.01m0 4h.01"/></>) },
  sidebarRight: { phases: [0, 1], body: (<><rect pathLength={1} x="2.5" y="3.5" width="19" height="17" rx="3.25"/><path pathLength={1} d="M15 4v16M18.2 8h.01m0 4h.01m0 4h.01"/></>) },
  layout: { body: (<><rect pathLength={1} x="3" y="4" width="18" height="16" rx="2"/><path pathLength={1} d="M9 4v16M15 4v16"/></>) },
  jitter: { body: (<><path pathLength={1} d="M2 18h20M4 8v6m4-9v9m7-5v5m5-10v10"/></>) },
  packetLoss: { body: (<><rect pathLength={1} x="2" y="8" width="5" height="6" rx="1"/><rect pathLength={1} x="17" y="8" width="5" height="6" rx="1"/><path pathLength={1} d="m10 8 4 6m0-6-4 6M12 17v5m-2-2 2 2 2-2"/></>) },
  frameDrop: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="15" rx="2"/><path pathLength={1} d="m8 8 8 7m0-7-8 7"/></>) },
  audioRepair: { body: (<><path pathLength={1} d="M2 10v4h3l4 4V6l-4 4H2ZM12 12h2l2-5 3 10 2-5h1"/></>) },
  puzzle: { body: (<><path pathLength={1} d="M4 3h5a3 3 0 1 0 6 0h5v6a3 3 0 1 0 0 6v6h-6a3 3 0 1 0-6 0H4v-6a3 3 0 1 0 0-6Z"/></>) },
  speakerOff: { phases: [0, 1], body: (<><path pathLength={1} d="M4 9v6h4l5 4V5L8 9H4Z"/><path pathLength={1} d="m17 9 5 6m0-6-5 6"/></>) },
  theater: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="16" rx="2"/><path pathLength={1} d="M2 8h20M2 16h20"/></>) },
  theaterExit: { body: (<><rect pathLength={1} x="2" y="4" width="20" height="16" rx="2"/><rect pathLength={1} x="6" y="8" width="12" height="8" rx="1"/></>) },
  speaker: { phases: [0, 1], body: (<><path pathLength={1} d="M4 9v6h4l5 4V5L8 9H4Z"/><path pathLength={1} d="M16 9a4.2 4.2 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></>) },
  sliders: { body: (<><path pathLength={1} d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle pathLength={1} cx="8.5" cy="7" r="2.5"/><circle pathLength={1} cx="15.5" cy="17" r="2.5"/></>) },
  settings: { body: (<><path pathLength={1} d="M9.76 5.79 10.04 3.22A9 9 0 0 1 13.96 3.22L14.24 5.79A6.6 6.6 0 0 1 16.26 6.96L18.62 5.91A9 9 0 0 1 20.59 9.31L18.5 10.83A6.6 6.6 0 0 1 18.5 13.17L20.59 14.69A9 9 0 0 1 18.62 18.09L16.26 17.04A6.6 6.6 0 0 1 14.24 18.21L13.96 20.78A9 9 0 0 1 10.04 20.78L9.76 18.21A6.6 6.6 0 0 1 7.74 17.04L5.38 18.09A9 9 0 0 1 3.41 14.69L5.5 13.17A6.6 6.6 0 0 1 5.5 10.83L3.41 9.31A9 9 0 0 1 5.38 5.91L7.74 6.96A6.6 6.6 0 0 1 9.76 5.79Z"/><circle pathLength={1} cx="12" cy="12" r="2.6"/></>) },
  more: { solid: true, body: (<><circle pathLength={1} cx="5" cy="12" r="1.5"/><circle pathLength={1} cx="12" cy="12" r="1.5"/><circle pathLength={1} cx="19" cy="12" r="1.5"/></>) },
  mountain: { body: (<><path pathLength={1} d="m3 18 5.5-8.5L13 15l3.5-5L21 18H3Z"/></>) },
  balance: { body: (<><path pathLength={1} d="M12 4v16m-5 0h10"/><path pathLength={1} d="m12 6-6 1.5L3.5 13a3.1 3.1 0 0 0 5 0L6 7.5M12 6l6 1.5 2.5 5.5a3.1 3.1 0 0 1-5 0L18 7.5"/></>) },
  branch: { body: (<><circle pathLength={1} cx="6" cy="6" r="2.5"/><circle pathLength={1} cx="6" cy="18" r="2.5"/><circle pathLength={1} cx="18" cy="8" r="2.5"/><path pathLength={1} d="M6 8.5v7M6 13c5 0 5.5-2 9.3-3.2"/></>) },
  clock: { body: (<><circle pathLength={1} cx="12" cy="12" r="9"/><path pathLength={1} d="M12 7v5.2l3.4 2"/></>) },
  bug: { body: (<><rect pathLength={1} x="7" y="7" width="10" height="13" rx="5"/><path pathLength={1} d="M9 8a3 3 0 0 1 6 0M10 6 8 4m6 2 2-2M12 11v9M7.4 10 4 8m3 5.5H3m4.4 3.5L4 19m12.6-9L20 8m-3 5.5h4m-4.4 3.5 3.4 2"/></>) },
  cpu: { body: (<><rect pathLength={1} x="7" y="7" width="10" height="10" rx="2"/><path pathLength={1} d="M10 2v3m4-3v3M10 19v3m4-3v3M2 10h3M2 14h3m14-4h3m-3 4h3"/></>) },
  cast: { body: (<><path pathLength={1} d="M3 8V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3M3 12a8 8 0 0 1 8 8M3 16a4 4 0 0 1 4 4"/><circle pathLength={1} cx="3" cy="20" r="1.35" fill="currentColor" stroke="none"/></>) },
  sun: { body: (<><circle pathLength={1} cx="12" cy="12" r="4"/><path pathLength={1} d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></>) },
} satisfies Record<string, GlyphDefinition>;

export type GlyphName = keyof typeof PATHS;

export function Glyph({
  name,
  size = 18,
  className,
  draw,
}: {
  name: GlyphName;
  size?: number;
  className?: string;
  /**
   * Draws the icon in as it appears, for a state its control has just entered.
   * Hover/focus replay belongs only to primary actions; ordinary controls keep
   * their icon visible.
   */
  draw?: boolean;
}) {
  const icon: GlyphDefinition = PATHS[name];
  const isSolid = icon.solid === true;
  const spins = className?.split(/\s+/).includes("lr-spin");
  const phases = icon.phases;
  let body: ReactNode = icon.body;
  if (phases) {
    const total = Math.max(...phases) + 1;
    body = Children.map(icon.body.props.children, (shape, index) => {
      const style = { "--glyph-stroke-start": phases[index] / total, "--glyph-stroke-share": 1 / total } as CSSProperties;
      return cloneElement(shape as ReactElement<{ style?: CSSProperties }>, { style });
    });
  }
  const glyphClass = [
    "lr-glyph",
    draw ? "lr-glyph-draw" : null,
    isSolid ? "is-solid" : null,
    name === "bars" ? "lr-signal-bars" : null,
    className ?? null,
  ]
    .filter(Boolean)
    .join(" ");
  const graphicRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const graphic = graphicRef.current;
    if (!draw || !graphic?.closest(":is(button, a):is(.lr-btn.is-primary, .lr-tv-overlay)")) return;
    return bindSvgReplayOnPointerEnter(graphic, () =>
      !graphic.getAnimations({ subtree: true }).some(animation => animation.playState === "running"));
  }, [draw]);

  return (
    <svg
      ref={graphicRef}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={isSolid ? "currentColor" : "none"}
      stroke={isSolid ? "none" : "currentColor"}
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={glyphClass}
    >
      {isSolid || spins ? <g>{body}</g> : body}
    </svg>
  );
}
