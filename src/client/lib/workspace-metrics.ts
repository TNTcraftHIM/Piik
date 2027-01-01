/** The workspace's measures in CSS pixels, and the form each size takes. Stylesheets size the same columns with
    tokens: `--room-list` and `--room-inset` in channel-living.css, `--workspace-rail` and `--room-companion` in
    sidebar-heading.css. tests/workspace-metrics.test.ts keeps both sides equal. */

/** The widest workspace that takes the phone form: drawers, one column and bottom sheets. Floating panels and
    stylesheets outside a workspace compare the window with it, as `max-width: 600px`. */
export const PHONE_WIDTH = 600;
export const ROOM_LIST = 232;
export const ROOM_RAIL = 72;
export const COMPANION = 320;
export const ROOM_INSET = 16;
/** A picture keeps 640 px inside the stage's inset on each side before a column beside it gives way. */
const PICTURE_STAGE_MIN = 640 + 2 * ROOM_INSET;
/** Below this width the room list is never a column of its own: it stays a rail and opens over the room. */
const ROOM_LIST_COLUMN_MIN = 900;
/** Below this height scenery yields (channel-living.css) and the personal dock moves from the left column to a bottom bar. */
export const SHORT_WORKSPACE_HEIGHT = 520;
/** Whether the window is on a phone, upright or on its side. `workspaceLayout` says which form fits the window itself. */
export const onPhone = (view: Window) => view.matchMedia("(pointer: coarse)").matches
  && Math.min(view.screen.width, view.screen.height) < SHORT_WORKSPACE_HEIGHT;
/** The least phone height that keeps the room panel below a picture with both usable. The stage there takes at most
    42% of the height (channel-living.css) and must hold a picture at its least, 160 px, with its control bar: 52 px on a
    touch screen, whose 44 px controls keep 6 px from the television's corners. The bars and the panel's least fill the
    rest. A shorter phone, as in a split screen, opens the panel over the room. */
const PANEL_BELOW_PICTURE_MIN_HEIGHT = 505;

export function workspaceLayout(width: number, height: number) {
  const phone = width <= PHONE_WIDTH;
  return {
    phone,
    shortHeight: height < SHORT_WORKSPACE_HEIGHT,
    panelFitsBelowPicture: height >= PANEL_BELOW_PICTURE_MIN_HEIGHT,
    roomListFits: width >= ROOM_LIST_COLUMN_MIN,
    // The room list folds to its rail first; the companion pane closes after it.
    picturesFitWithChat: width >= ROOM_RAIL + COMPANION + PICTURE_STAGE_MIN,
    picturesFitWithRoomList: width >= ROOM_LIST + PICTURE_STAGE_MIN,
    picturesFitWithRoomListAndCompanion: width >= ROOM_LIST + COMPANION + PICTURE_STAGE_MIN,
  };
}
