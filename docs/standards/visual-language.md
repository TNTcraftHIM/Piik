# Visual Language

This is the single design handbook for Piik's shared Web/App interface:
action ownership, grouping, layout, control/surface selection, illustration,
semantic colour, motion and guidance. Start with [action ownership](#action-ownership-and-grouping),
then choose the [control](#control-selection) and [surface](#surface-selection).
New UI work follows this file and the local `/__tooltip-preview` catalogue.
[Media status](./media-status.md) owns which facts justify each status and
[who owns playback](./media-status.md#playback-ownership). Neither an
illustration nor its colour creates product state.

Use one stroke language for single concepts, small panel comics for causes and
sequences, and literal scene objects for people, rooms and media. Glyphs do not
form sentences. The same meaning and visual hierarchy work in every registered
language, in both themes and at narrow widths.

Piik's living room uses simple silhouettes, generous space, rounded controls
and a small responsive bounce. Playfulness stays restrained: clean silhouettes,
balanced proportions, quiet expressions and brief gestures, not infant
proportions, exaggerated grins, dense cute decoration or picture-book styling.
Clear hierarchy and legible interaction keep the playful details easy to use.
This applies to comic hints, status overlays and entry/error scenes.
The [copy guide](./copy.md) owns its voice.
The [public introduction guide](./public-introduction.md) owns website and film
hierarchy.

Consistency governs meaning, cast and interaction, not identical compositions.
Give each explanation a recognisable little scene: a welcoming hop, a curious
peek or a character leaning into an action. Anticipation, a soft landing and
staggered responses make movement expressive. Reuse drawing primitives and motion
ownership; do not reduce distinct situations to one layout with a swapped symbol.

## Typography

Trusted application and native-window surfaces share the system/CJK and monospace stacks in `src/client/ui/typography.css`. Use monospace for technical values that benefit from aligned characters. Pair size and line height for each role. Use regular weight for reading and strong weight for emphasis.

| Role | Default size / line height | Use |
| --- | --- | --- |
| badge | 11 / 14 px | Compact identity labels and counts |
| caption | 12 / 16 px | Metadata and window captions |
| label | 14 / 20 px | Controls and compact rows |
| body | 16 / 24 px | Messages and descriptions |
| heading | 20 / 28 px | Room and panel headings |
| title | 24 / 32 px | Page titles |

Balance multiline headings and keep short words from dangling at the end of paragraphs. Break short status messages between phrases with the shared `--phrase-break`. Japanese copy breaks between phrases and starts no line with a small kana ([W3C JLReq](https://www.w3.org/TR/jlreq/#characters_not_starting_a_line)). Allow long names and addresses to wrap within the panel.

Allow user-adjusted text spacing without losing content or controls. [Fluent typography](https://fluent2.microsoft.design/typography) and [W3C text spacing](https://www.w3.org/WAI/WCAG22/Understanding/text-spacing.html)

## Layout And Input

### Action Ownership And Grouping

Determine an action's **target, effect scope, authority and lifetime before its
frequency, emphasis and position**. The product models own these facts; layout
only expresses them. A gear, speaker or pause icon does not establish scope.

The responsibility map:

| Responsibility | Target and effect | Group and boundary |
| --- | --- | --- |
| App and site utilities | App connection, presentation preferences, help and the current site's identity | Stable shell area; site maintenance attaches to site identity, separate from personal settings |
| App entry and management | Saved destinations, exact-origin device approval, local hosting and updates | One site-management list and detail surface separates bookmarks, device consent and startup preference; invitation entry and local hosting stay distinct, and the page does not own the hosted runtime or update operation |
| Room navigation and management | The named room's conversation, invitation, access and room settings | Room identity, directory and room tools; browsing a room is separate from joining an activity |
| Personal voice | This user's voice participation, microphone and listening | Stable personal activity area identifying the actual voice room; selecting its controls and opening that room are separate actions; device-wide settings retain their wider scope |
| Publishing and source | A particular share and what its recipients receive: source selection, broadcast pause/stop, source sound and input permission | Controls attached to that share; starting a share names its destination room |
| Local viewing | Playback, volume and picture fit for this player | The corresponding player. Shared playback preferences open the personal settings editor. Publishing controls form a separate group. |
| Layout and window | Focus/grid, fullscreen and detached presentation | A distinct viewing group; changing presentation preserves the existing media/session owner |
| Participation | Reactions, counts and who watches a particular share | Beside that share's identity; room-wide presence and personal voice do not become per-picture settings |
| Message and draft | A particular message's reaction/reply/mention, or the current composed message | Actions beside the message or composer; history retention belongs to conversation settings |

Apply these rules in order:

1. **Establish the target.** Name the affected object and who experiences the
   result. Persistent activity controls continue to name their actual target
   after navigation; the currently browsed room does not silently retarget them.
2. **Group by effect and task.** Actions with the same target, effect scope and
   subtask belong together. Distinguish publishing from local playback, and
   navigation from activity commands, even when their icons look alike.
3. **Order by the user's work.** Identify/select, act, adjust, then inspect.
   Keep high-frequency actions directly reachable and the current task's main
   progression clear. Direct access does not require every action to be bright,
   permanently visible or equally prominent.
4. **Separate consequences.** Stop or remove remains attached to its object,
   with spacing and the shared danger treatment where appropriate. Closing a
   panel, stopping one's viewing and ending a broadcast must remain distinguishable.
5. **Add boundaries for a reason.** Use proximity, alignment and a heading
   before a border. A separate object, task or blocking stage can justify a
   separate surface; embedded contents reuse the host's title, frame and status.
6. **Disclose a named task.** Detailed sharing, playback or connection options
   use their existing settings entry. Do not create a generic overflow menu to
   conceal an unresolved group or fill an empty corner. Follow the shared
   [space priorities](#space-priority) before moving an action.

These choices apply public guidance:
[Fluent toolbars](https://fluent2.microsoft.design/components/web/react/core/toolbar/usage)
group related tasks, [Apple toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars)
distinguish functions and important actions, and
[context menus](https://developer.apple.com/design/human-interface-guidelines/context-menus)
remain related to their target.
[Discord's screen-sharing guide](https://support.discord.com/hc/en-us/articles/360040816151-Go-Live-and-Screen-Share)
distinguishes sharing, listening, viewing and window controls; Piik retains its
own independent voice/share lifetimes. These sources do not prescribe Piik's
pixel geometry, room model or exact control placement.

### Alignment And Input

Use a 4 px spacing scale. Start with 8 px between related actions, 12 px
between a control and its text, 16 px inside a panel and 24, 32 or 48 px
between larger groups. These are Piik's defaults. Let gaps yield before
touch targets or legible text on narrow screens.

Align the visible edges of text, icons and framed controls. Titles start on
the content line. Actions and values end on the opposite line. A quiet button
can reach into the margin if its full target and focus ring stay inside the
surface. In a panel heading, keep the hover backgrounds of Back and Close
at least 8 px from the panel's inner side edges. A desktop sidebar centres icons on its collapsed rail and starts
names under the heading. The launcher and room use the same two lines.

Use spacing, alignment and type hierarchy to group UI facts. Write explanations
as normal localized sentences; keep names, device labels, status and actions in
their existing visual groups rather than joining them into dotted strings.
A middle dot is reserved for short, genuinely peer metadata such as compact
measurements or version details.

Keep contextual groups near their named target and personal activity groups
stable as the viewport changes. Light separators distinguish tasks without
turning every region into a card. These choices follow
[proximity](https://www.nngroup.com/articles/gestalt-proximity/) and
[visual hierarchy](https://www.nngroup.com/articles/principles-visual-design/).

Use the shared living-room imagery: the television represents media, and the
couch and pawns make presence spatial. Keep the current room name prominent.
Decoration clarifies product facts without creating another state model.
Universal digits, transport symbols, URLs and measured values remain literal
when the user needs the data.

Functional controls use native buttons/inputs and localized accessible names.
Pointer cursors identify actions, navigation and controls that change a setting;
text inputs use text cursors. Read-only status and metric indicators, passive
labels and illustrations keep the ordinary arrow, even when tapping reveals an
explanation; such help-only triggers stay native buttons for keyboard and touch
access.
Hover, keyboard focus and touch receive equivalent guidance. Keep information
order and interaction ownership consistent across languages, themes and viewport
sizes. Reflow or bounded scrolling must not hide a primary action, truncate an
essential value, overlap controls or change meaning.
Keep a compact value and its direct actions together when rows wrap. Let
independent groups reflow; do not stretch short values to fill a phone row.
Keep existing controls in their established positions as a room becomes active.
Represent missing room identity with a passive placeholder in its own slot;
do not move unrelated controls into that space to fill an empty state.

### Space Priority

Allocate space by task. Preserve content, target identity, necessary state and
required actions. Remove repeated explanations and secondary metadata first.
Condense familiar controls to icons with accessible names and tooltips. Keep
toolbars on one line by moving lower-priority actions into the existing menu.
Use labels in that menu. Other surfaces can reflow whole groups when this
keeps the next action in reach. Avoid unnecessary wrapping and scrolling on
either axis. [Fluent toolbar guidance](https://fluent2.microsoft.design/components/web/react/core/toolbar/usage)
A name gets space before its supporting edit action. Preserve essential values,
units and usable input widths. Primary, destructive and unfamiliar actions need
enough visible identity to distinguish their effect; keep wording where an icon
would be ambiguous.

Use the interface font for settings, including automatic values. Align numbers
and units on the text baseline. Show step buttons when a few adjacent choices
are useful, such as people, frames per second or tenths of a megabit. Keep
direct entry for identifiers, broad ranges and automatic values. Preserve
keyboard adjustment and the field's position when the value changes.
[Carbon number input guidance](https://carbondesignsystem.com/components/number-input/usage/)

Use the shared size variants or the existing embedded-action family's density.
Its owner supplies dimensions, icon alignment and feedback in every caller;
a single card or preview does not invent another size, palette or motion rule.
If required controls and a recognisable target cannot fit, increase the surface's
minimum size or use bounded scrolling instead of deleting the functionality.
Do not move action targets when a count, label or hover state changes.
Let new content use free space or float above the layout. Keep the grid/focus
toggle anchored within the same viewport and task as titles, counts and
status change. Responsive reflow may reorganize groups. This follows
[WCAG 3.2.3's relative-order and spatial-memory rationale](https://www.w3.org/WAI/WCAG22/Understanding/consistent-navigation)
and [web.dev's guidance on unexpected movement and misclicks](https://web.dev/articles/cls).

Room layout follows the available container width and height. Pictures, messages
and the composer get space before decorative scenery. A compact presence strip
and the existing room tool keep participant interactions accessible in short
windows. Media and history own their scrolling; the composer and live voice
controls remain reachable. When columns fit, use them instead of forcing every
region into a short vertical stack. Beside a picture, the room list folds before
the companion pane. Count only occupied columns when deciding what fits, while
preserving explicit navigation and companion choices. Moving content between surfaces preserves
the same component and session rather than creating a second UI or connection.

Apply these priorities through existing layout and control owners, with no
platform-specific layout manager. A page without horizontal overflow can still
hide its useful content. [W3C reflow guidance](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html)
permits reorganizing panels while preserving access to their content and actions.

### 3.0 Room Workspace

Room navigation and administration stay together in the room list. The name
selects a room; its adjacent settings action manages that room without changing
the current conversation or activities. Room, site maintenance and creation
tasks share the native settings-dialog shell, with their own forms and
permissions.

The shell, floating surfaces, dialogs, panels and toolbars share the surface
radius. Controls and cards inside use the inset radius. For a nested preview
or selection, subtract the enclosing padding and border so the corners are
concentric. Attached panes share straight edges. The root tokens in
`styles.css` apply to previews and detached panels too.

The native window owns the outer application frame. Internal pages fill that
frame and share header alignment; standalone Browser pages retain their page
frame. This does not remove meaningful content cards or create separate page
implementations. One application identity is visible. Shared modal materials
stay consistent across the content and any separately trusted window controls,
whose commands stay with the native host.
The main Windows caption contains only window controls. In the App,
**Return to launcher** opens the launcher. Its **Channels** list holds
the App's own channel and saved channels. On Windows, **Open Piik** in
the tray brings the current App window to the front. In browser mode,
clicking the tray icon opens the launcher in the system browser.
**Visited channels** follow the launcher's address form, or
the list in the phone's channel drawer. List a temporary address there only
while its channel is in use or was just left. A star saves an eligible address
in place without granting App access. **Save a channel** opens
the address form and **Manage** opens an existing channel's details. The
launcher's channel list opens saved addresses.

In the expanded launcher sidebar, align channel rows whether or not they have
a saved name. Put the name above the address and status icons beside the
address. Show their meanings in the row's hint and accessible description.
A lock means **Allow and open**. Remove it once access is granted. Keep the
markers for the startup destination and current channel independent. Reveal
the full name and address in the hint when either is cut short.

The ellipsis opens More options
in both workspaces. The settings icon opens a settings surface; a chevron opens
choices attached to the current action.
The launcher's integrated header and navigation use the same frame surface in
both themes; the room canvas keeps its own surface.
The launcher opens on a hero that ends on a rule. The slogan, one line about
this device's channel and the page's one filled action lead; Piika stands on
the rule beside them, [drawn with the start](#the-launchers-drawing). The hero
takes the height the rest of the page leaves, and its figure and headline grow
with it. Below the rule, show the address in use before any retained offline
address. Keep a retained offline address copyable without making it a link.
Follow the addresses and errors with the address form and the visited
channels, side by side where the page is wide. Where space permits, reserve
room for an update at the foot of the page. Use that space for addresses
and startup errors before shifting the hero or its buttons. In a narrow
page the figure stands in the middle between
the headline and the start; where that page is low as well, it stands beside
the headline and the hero is as tall as its words. On a phone in landscape,
the channel list opens over the page. When space allows, the headline and
start button share a row beside Piika to leave room for the address field.
When height runs short the hero shrinks, the playful line goes, then an
update's summary, and then the page scrolls.

The upper room title uses the room's name without a repeated room icon in either
layout. The room's own actions sit beside that title: the invitation opens a
card and the room tool opens a window. Keep identity, voice and sharing
controls together in the personal dock.
The left list contains the site's rooms. The Piik mark and site name open
the channel menu with the room overview, connections and site settings. The site
identity and room heading occupy the same header row when the room list is
shown. On phones, opening the room list replaces the room name with the
site identity. Keep the room list toggle, More and the panel toggle in
place. Put Invite before the room name. On desktop, place the room
window control after the name. On phones, keep it beside the sharing controls
when available. If the sharing controls disappear, keep an open window reachable
from the heading. On desktop, the top bar spans the entire window on one continuous surface
(`--surface-room`). The left sidebar’s frame surface (`--surface-frame`)
begins below the top bar. When the left sidebar is expanded (`full-expanded` or
`minimal-pinned`), Piika, the channel icon and name form one menu button
in the `232 px` column. The left divider aligns with the sidebar’s right edge
before `[◧] Invite <room>`. The channel menu begins with the channel icon
and full name, wrapping long names so touch users can read them. Pressing any
part of that button again while its menu is open goes to the room overview.
When folded to the `72 px` rail or in Minimal (`full-rail`, `minimal-collapsed`,
and transient hover peek), the channel identity collapses to `brief`
(`Piika ▾`) and the divider aligns with the `72 px` rail edge using the shared
`--workspace-pane-motion` transition (`--site-bar-edge`), keeping `[◧]` in the
top bar right after the divider without shifting during hover peek.
The right divider follows the open panel’s left edge and separates App
and More options from the panel controls. The right toggle stays beside the
window controls or the window edge. Keep one row where space permits.
Truncate a long room name with an ellipsis before condensing top-bar
buttons. Use the unboxed Piika outline for the App entry and compact
App confirmations. The outline uses the theme's action blue or the primary
button's text colour on a filled action. Place the status badge at the
top end of the mark, clear of the eyes. The entry's short text hint
describes what the action does or which step is pending. Keep
the connection panel's labeled actions text-only.
On phones and in a condensed bar, shorten **Connect App** to **App**.
When the first six em of the title no longer fit, reduce App to its icon
with the status badge, then **Invite** to its icon. On a phone, opening the
room list makes the channel name the title. Its icon gives way before the App
label. Reveal a truncated name on hover or focus.

The right sidebar has one tab list for Chat and People. On desktop, place it
between the right divider and the toggle when both the tabs and their tools
fit. Otherwise keep them at the top of the panel. Moving between these
positions preserves focus and drafts. Omit Chat only when it already occupies
the main area. Opening the room window preserves the sidebar tabs. Put the
member count on the People tab. Mark
unread chat on its tab and the right sidebar toggle. The toggle opens Chat
while it marks unread chat, otherwise the last available tab chosen for the
room, initially Chat when available. Switching tabs preserves drafts and
playback.

On the channel home the sidebar shows People alone, using the same member
directory as the room. Full opens it when the list, home and sidebar all
fit. Minimal, narrower windows and phones start with it closed. Home and
room choices are independent. Keep a room invitation's entry form clear
until the person opens People.

Use the [connection bars](#symbol-reference) to open details for the activity
beside them. In the picture’s bottom bar, let the sharer’s name yield
space to the controls at the end of the row. Place the viewer count before
reactions, then the connection button and picture actions. Hide the
button with the controls in fullscreen. In the voice dock, place it
between the room name and the voice controls. In Minimal it sits immediately
before the microphone. A folded rail shows it when the voice connection is not
normal.

**Playback settings → Connection details**, **Voice settings →
Connection → Connection details**, failure help and the channel menu’s
**Connection details** item provide additional entry points. On desktop, use the
shared non-modal `FloatingPanel`. It starts at the top right below the header
and remembers its position while mounted. Keep the picture undimmed. Allow
dragging, resizing and, on capable browsers, detaching into a separate
window. On phones, use a bottom sheet that scrolls internally.

Screen and voice controls open **My connection** for the selected activity.
Show the current state and confirmed route first, then the main readings.
Expand **Detailed metrics** for the remaining readings. The channel menu
opens **Room network** with the topology, forwarding details and four groups
of metrics.

On phones, place the Chat and People tabs below the picture when the
picture controls, panel and voice bar all fit. Otherwise open
the panel over the room content and keep the voice bar in reach. Back closes
the panel in one step, also with the phone turned on its side. Keep the tabs
compact. On phones, a horizontal swipe can change tabs or open a room list.
Keep the buttons available. Leave screen edges, text input, horizontal lists,
the picture and remote control to their own gestures. Cancelled or multi-touch
gestures do not navigate.

Keep message search in Chat. The room list and People have no search field.
On channels with a paged directory, opening **Rooms you’re not in** loads
the first page. Keep **Load more rooms** available alongside scroll loading.

Place **Search messages** at the top trailing corner of the message log in
the room, sidebar and room window. Open and focus the field over the log
without moving messages. Keep keyboard targets clear of the field. Close
an empty search when focus moves elsewhere within the page.
Keep floating chat actions clear of the search button and its open field.
Outside text composition, Escape in the field or chat results clears the
query and focuses the field. With an empty field it closes search and returns
focus to the button. Neither action dismisses the pane.

Chat results cover the log and preserve its place. Match text and attachment
names in confirmed messages loaded for this room, newest first. Show how many
messages were searched and load an earlier page only on request. Choosing a
result reveals and focuses its message. Refocusing the field restores results.
A covered log cannot advance the read marker. Pinning a click-through room
window closes search and brings the newest messages into view.

When two or more pictures are open, each picture offers Focus. The
focused picture offers Grid view in the same place. In theater mode,
the header holds the source selector and Grid view. Leaving theater or
fullscreen shows the layout from before. One picture has no
theater header, except as the title bar of the App's integrated window.
When the only picture left is an ended share, show available shares in
its place. Keep the room layout until the viewer chooses what to watch.
Theater replaces the room header and voice dock. Its picture caption
keeps the current call controls and the sidebar toggle with its unread mark.
The temporary panel opens beside the picture. Back closes that panel first.
In the phone layout, opening the panel returns to the room.

On supported phones, turning sideways can open theater for the single or
focused picture being watched. Keep the current layout during fullscreen,
while typing, with an open layer or when sharing that picture. Turning
upright returns to the room.

The room list shows who is present in each available room the viewer can enter,
with a person's Browser and App sessions combined into one identity. The arrow
beside the room name reveals names, including people browsing chat; folding it
changes only the local presentation. A folded navigation entry retains the
unread indication of the rooms it contains. Listening controls sit beside each
person whose voice is audible in that room. They affect only local playback.
The couch seats people present through chat or media. Selecting a seated person
opens their reaction palette. The headset shows voice state. The figure wears
one activity mark: sharing, files, then viewing, with remote control taking
precedence when present. A plus beside it indicates another active non-voice
category. When another source has a confirmed viewing failure, one alert
replaces the plus and the main activity remains visible. The seat's hint
and accessible description name the failed share and retain all activities.
The player owns the recovery action. While this viewer has paused listening to
a person whose voice reaches them, a red crossed speaker stands before the name
and the hint says so.
The people panel on the right covers the whole site. It uses the same presence
for its current-room group, then lists other online people and offline people.
An avatar or name opens an identity card, with destinations limited to rooms
already visible and readable in this snapshot. Directory entries keep member
management here and reactions on the couch.
Background forwarding and cached copies belong to connection and file details.
The couch anchors the bottom of the central body and reserves the full height
of its people, owner crowns, self markers and names outside the picture.
The personal area sizes to its controls; voice and sharing rows share the same
main-action and secondary-action columns. The left sidebar heading places **Create room** (`+`) beside the **Rooms**
title and keeps room **Reorder** at the far right. Align the desktop heading
with the room names. Keep its row in the folded rail, with **Create room**
when available, so the room rows stay in place. Sidebars collapse
independently. On desktop, the left sidebar expands, folds to the 72 px rail, or conceals in
Minimal mode strictly below the stationary top bar. The left divider and `[◧]`
stay in the top bar right after the channel identity, transitioning smoothly
between `232 px` (`Piika <channel> ▾`) when expanded and `72 px` (`Piika ▾`)
when folded or concealed via `--site-bar-edge` at the shared
`--workspace-pane-motion` cadence, while `[◧]` and `[◨]` symmetrically frame
the room section. Hovering `[◧]` while the list is collapsed—or the 8 px
left-edge trigger strip in Minimal (mouse only, using the shared 380 ms
hover-enter delay and a 500 ms exit grace)—or focusing `[◧]` peeks the next
form the list has: the 72 px rail where Minimal conceals it, the full list
where Full keeps the rail. A peek floats directly beneath the top-bar identity
group without shifting the divider, `[◧]`, or the canvas; clicking `[◧]` pins
the full list. The launcher keeps its
identity above and its sidebar toggle inside the navigation column.
Full and the launcher preserve useful targets in a folded desktop rail. Minimal
has a concealed state, a temporarily revealed rail and a pinned full
list. Its body column releases its width; media and selection surfaces align to
the full usable content area. Peeking slides the rail in from the left
without shifting the canvas; it stays open while hovered, focused, or holding
an open menu, and retracts when left, dismissed, or after choosing a room.
Clicking the left toggle pins the full list until explicitly closed (clicking
it while peeking pins directly). Both revealed forms reuse Full's navigation
colours and contents. Touch and pen use only the explicit toggle without an edge
trigger. Transient navigation does not change the saved preference or reflow
the media. The right companion pane opens only on click without an edge trigger.
Concealed navigation still reserves its entry row above the stage, so the
sidebar control never overlaps a television frame or playback controls.
Keep voice and sharing controls available. Group the microphone, listening
and leave buttons in that order. End the microphone menu with **Voice settings**.
If the browser blocks voice playback, show the listening control as inactive
and explain how to resume above the controls. Retry playback on a click, tap
or key press. With several joined rooms, the controls act on the room on screen
when it is one of them, and otherwise on the last one shown. A join offered
while the person talks elsewhere names its room.

In the launcher and both room layouts, group the avatar and name into one
profile button. Give settings a separate button. In Full, put the
dock below room navigation when it fits. In the expanded sidebar, hide the
settings label before shortening the nickname. In the folded rail, the avatar
opens **Personal settings**, with the profile in the first row.
When the workspace is short enough to hide the couch, Full shares Minimal’s
bottom bar and leaves the rail for room navigation. Keep the profile at the
start of the bar. On desktop, place call controls just left of centre and
**Start sharing** just right of centre. Let each group grow outwards.
During a call in another room, put **Join voice** after **Start sharing**
and name the room it joins. When a centred layout no longer fits, align the
controls to the end and put **Join voice** before **Start sharing**.
Preserve space for the name by hiding the settings label first, then the
call labels and, in the narrow layout, the **Start sharing** label. Show a
compact count for additional voice rooms. If controls still need more space,
wrap them and let the bar grow. The bar uses the
canvas colour and its upper divider spans to the window’s left edge.
The overview shows voice controls only during a call and names the room
where the call is active. Choose Full or Minimal from the overview or
the channel menu. The launcher owns saved channels.
Keep a room's activity line even when empty, and the row's height in the folded
rail. When ordering rooms, replace the list
heading with the scope and Done in place so the rows stay under the pointer.
Desktop drawers share the sidebar's 320 px width. Settings dock inside the
workspace, below the header and clear of the voice controls.
Beside a room, whatever stays open takes a column and the picture makes way for
it: the pinned room list, the right panel and a settings sheet. A settings
sheet uses the right panel's column and lies as flat; opening it over an open
panel moves nothing. Selecting a room control beside the sheet closes the sheet
and activates that control in one press. Pressing empty space only closes the
sheet. Unsaved changes dim the room and block interaction. Whatever shows only while it is
used floats above the room and moves nothing: a peek, a menu or a card. A drawer
that has no width for a column covers the room and dims it. This is the distinction
[Fluent draws between inline and overlay drawers](https://fluent2.microsoft.design/components/web/react/core/drawer/usage).
The launcher's sheet covers the end of its start form instead, whose rows would
otherwise rewrap and jump. Narrow layouts put the shared
navigation toggle in the header and use full-screen drawers without replacing
desktop preferences or reserving an empty rail.
In a narrow room, Back dismisses the uppermost share picker or settings dialog,
then the drawer that opened it. Once the room is visible, Back resumes normal
page navigation. Closing a drawer preserves the chat draft and returns keyboard
focus to its trigger.

Fit the task to its surface before adding scroll. For longer content, use
the shared thin scrollbar with the control edge colour on a transparent track.
On phones, source selection and settings tasks fill the available screen.
Keep the action row in reach while the content scrolls. Short actions use
a bottom sheet sized to its content, leaving the room header visible. While
open, the sheet keeps the height it has reached within the available space.
Keep secondary actions folded until needed. Confirmations stay centred. A backdrop
dims the room without blurring it. Menus, reactions and volume stay near
their triggers unless they belong to the sheet's task.

The media stage uses the available workspace. Grid gives watched pictures
equal weight; focus gives one picture the main area and keeps the others in a
thumbnail strip. When two or more pictures are tiled, opening another share
or starting your own adds it to the grid and brings it into view. Otherwise
it becomes the main picture. Selecting a share by name in the dock always
brings that picture to the main area.
All pictures share the same source-information bar below the
picture and action order. Thumbnail density retains the title, reactions,
watcher count/list and direct stop watching or stop sharing action. Its shared
playback controls keep play/pause, sound and playback settings available;
selecting the picture promotes it to the full controls without remounting its
player. An original webpage that is mounted only in the main picture uses a
quiet globe and source label in its thumbnail, so a black rectangle does not
suggest a live video preview. Explicitly focusing a picture reveals its main
area and preserves keyboard access after the focus trigger moves.

In wide and compact live screen captions, place the Remote control
shortcut and sound mark before the viewer count, reactions and connection
button when present. Follow with Switch source, Share settings, Pause and
Stop. Use icons for Switch source and Share settings. Pause is a toggle
with a stable name.
As space runs out, drop the Stop label, move Switch source into Share settings,
then omit the sound mark. Hide the connection indicator before it overlaps
another control. Keep requests, settings, Pause and Stop within their own tile.
On thumbnails, retain only Stop and any Remote control shortcut from the
publishing group.

Show the Remote control shortcut only while its panel is open or a request or
control session is present. Count only pending requests. Show a crossed
speaker when the share is inaudible, otherwise a microphone if the share's
microphone is on. Omit the mark in other cases. The mark opens the sound
tab or selects it without closing an open settings card.

At every width, place shared sound and microphone switches together at
the top of Share settings when both states are known. Disable unavailable
choices. Add the Remote control tile when supported. Keep the tiles equal
in width in one row while their short labels fit. Allow the grid to wrap
when space or text size requires it. Opening Remote control closes the
settings card and opens the
share's control panel or focuses its detached window. Viewing the panel
grants no control. Sound settings below show
the volume viewers hear and the active microphone input.
A page watched together keeps its source shortcut in the caption. If a
focused control disappears, move focus to the same share or its replacement.
Fall back to a nearby share or the dock. Keep the row on one line outside
theater. In theater the actions can wrap below the source name. When fewer
than about five characters of the name would fit, move reactions and the
viewer count to the corner of the picture, where they show and hide with its
controls. Reserve the tile from source selection to the first frame. Place
Cancel where the tile's close button goes.

In full-size synchronized playback, the timeline takes the width of the playback
bar and the time readout sits beside the transport controls. The sharer can
scrub with a pointer or keyboard. Hovering previews the time under the
pointer without seeking. Followers see read-only progress. Live media
shows the live state and uses the available replay window for the timeline when
one exists. Mute is one tap away. A short listening-volume slider sits beside
mute in the main picture and in playback settings for thumbnails. Picture-in-picture,
theater and fullscreen share the playback bar. When space runs out, keep
fullscreen visible first and group the other window actions in a labeled menu.
Speed belongs in the sharer's playback settings. Embedded
players retain their own transport controls.

The source-information bar keeps publication, audience and leave actions
available while playback controls hide when idle. **Start sharing** opens the
source picker. Settings for the next share appear
beside the sources or under **More options** on a narrow screen. In every
layout, replace the dock’s Start sharing button with one share list control
from the first share on. Count published shares. Keep Start sharing secondary
while sharing or awaiting App confirmation. Indicate a
failed start or pending App confirmation on the control. If no other layer
is open, reveal the list once for that event without moving focus.
Control groups size
from their actual contents before the remaining width goes to source names and
counts. A viewport breakpoint does not force an action group onto another row
when it fits; source labels and count summaries yield space first. Upper and
lower surfaces are judged together against the remaining visible picture,
including paused frames and thumbnails. Narrowness alone adds no opaque row over
the video and moves no controls into a new row that shrinks it. Conversation and
people are optional companion surfaces; narrow layouts switch surfaces instead
of squeezing several unusable regions together. Source controls stay with their
picture, and personal voice controls keep their own activity scope.
The room tool opens a second view of the room. Keep the page's conversation
and couch in place. Both views share a draft. Each owns its own search and
scroll position. Open the compact external window directly when supported.
On desktop, offer the in-page panel as the fallback. Activating the same control
again closes an interactive tool or unlocks a pinned one.
The page keeps its voice controls. Chat and Voice share a second set of
controls for the same call in the detached window's footer. Voice lists
everyone in the selected voice room, including the local participant.
Highlight speech without reordering the list. Leaving the last voice
room returns the window to Chat. Closing the window preserves voice participation.
Its Chat tab carries the page's unread mark while Voice is shown.
On supported Native windows, pinning either tab hides the controls and
lets clicks pass through to the window below. Unlock it from the main
page. On windows with per-pixel transparency, offer one switch,
**Transparent background**, on by default. Omit it on other windows.
Preview the setting while the pin controls are open. With transparency
on, leave the pinned background clear and
outline text and icons for contrast.

The focus filmstrip is compact and left aligned, with bounded thumbnail widths.
Place it below the focused picture or in a column beside it, whichever leaves
that picture larger. Thumbnails that do not fit scroll there, and the focused
picture stays in place.
Grid cards keep equal visual weight and column widths, centering an incomplete
last row. This follows the [same alignment used by Jitsi's tile view](https://github.com/jitsi/jitsi-meet/blob/70143c68c21019d9a17a1ce04c39675fff41aa0f/react/features/filmstrip/components/web/ThumbnailWrapper.tsx#L189).

Group the pictures with the list of other available shares. Where the
pictures are bound by the height and leave the width of a preview free, the
list stands beside them. Otherwise it stands below them.
While a phone's panel covers the room, the list stands at the top of the
panel as its rows alone.
Separate the pictures and list by the room inset on desktop and 8 px on
phones. Leave spare space above and below the group. On short screens keep
the top reachable.

### 3.0 Room Layout Choice

Apply the chosen layout immediately to the overview and the room. The room
list and personal controls follow the same layout in both places. Keep the
entry above the two previews and preserve their position as space permits.
Hover and focus animate the picture inside each target.
Reserve one space for either description. In short windows the entry and
previews share the available height. Keep the two labelled previews together
and in proportion. In short windows, omit the decorative channel mark,
overview greeting and menu reminder as needed. If the previews no longer fit,
keep both layouts available from the channel menu. Allow vertical scrolling
if the actions still need space. Inside a room the room list can slide along its edge.
Show the last room while the member can still read it. Full uses a card
under **Last visited** with the room list's status. Minimal puts the room
name on one line above the television's actions. Selecting either opens the
room, including when it is offline.
A first visit offers **Create room** when the member can create a room and
has none of their own. Minimal
puts **Start sharing** in the television when sharing is available.
**Join a room** sits beside the first room creation action or Minimal's
**Start sharing**. The join form replaces the entry actions and the last
room. Back restores the entry and returns focus to **Join a room**.
On a phone, wait for a tap on the field before opening the keyboard. Accept a
channel address, an invitation link or a six-digit code for this channel.
Name the destination before switching to another channel. Offer a shortcut beside the join heading
when the room list contains rooms and is collapsed. The overview offers **Invite**
only when a public room is online. It shares the channel address. Inside a room,
**Invite** shares that room's invitation.
The launcher sidebar owns saved addresses. App settings list every address with
App access, each with its own Revoke.
App settings open in the main window.
Use Minimal until the recipient chooses a layout. Save an explicit choice
immediately, including a selection of the current default. Keep older invitation
links readable without overwriting the recipient's choice.
The mascot, channel name and chevron open one menu at the top left. It
contains the room overview, layout choices, and any available channel settings
and return to the launcher. With the menu open, pressing the mascot again
opens the room overview. Pressing the chevron again dismisses the menu.
Each site saves the choice on its own origin.
Keep focus on the selected preview as the layout changes.

Full keeps the room list and conversation in reach.
Minimal puts sharing and playback first, retaining the shared navigation entry
and revealing the room list and chat on demand.
Both use the same room header, media stage, couch, room tool and joined voice controls.
The invitation keeps the link and its primary copy action first. On phones
whose browser can hand a link to another app, **Send invitation** stands
beside Copy and opens the system's own sheet. Place Reset
beside the value it replaces and confirm the effects in place. Label a room
code that needs a password directly. Keep the QR code and room code folded
until opened. Place the save action in the QR heading. For room managers,
show who the link lets in next to **Access settings** below the link.
When the room has a password, put the link type choice above that line.
Open **Access settings** at the access choices and focus the checked
choice when present. After saving, cancelling or explicitly closing settings
opened from an invitation, return to the current link if the same room is
selected and the person still manages it. Continuing elsewhere in the room
leaves the invitation closed. A failed save keeps the draft open.

Changing the view never creates a room or starts, stops or reassigns an activity.
Activities already in progress retain a visible status and an explicit exit.

Minimal offers Start sharing on the overview and on the room owner’s empty stage. Guests see a waiting message and can start
their own share from the room controls.
When the room is offline in Minimal, keep the television on the empty stage.
Show only the small offline illustration inside it. Place the reason and any
available actions above the television.
While a share waits for its room to come back, it keeps its name and Stop,
and says that it waits. Its viewers and the voice bar read the same. If the wait ends the share or the person's voice, the offline reason says so.
In another room, one line names the lost room and what ended there. It stays
until the person returns to that room or closes the line.
From the Minimal overview, **Start sharing** returns to the last room and
opens the source picker. For an offline room or one where the person is
already sharing, show **Open room** instead. With no previous room and
permission to create one, **Start sharing** creates a room
with the same default name as Full. Sharing starts only after source
selection. The picker uses the shared
surface bounds, independent of the sidebar's reveal state.
The sharing entry keeps its label, cast icon and shared control styling when
other people are already sharing. The first Watch action in a room has the
primary fill. While watching a picture, the other Watch actions are secondary.

### Content Rows And Embedded Actions

At the end of a conversation, show each outgoing message with a clock while
it waits for confirmation, the ones whose files are still being prepared last.
Replace it in place on success. On failure, remove the pending row and offer
the existing retry action. Files being prepared and failed messages wait above
the composer, in a list that scrolls before it crowds out the composer.

Content rows and controls have different emphasis. Apply the same distinction
in conversation, room lists and compact tool panels:

| State or action | Presentation |
| --- | --- |
| Pointer over a message | A quiet background change; message text stays selectable. No full-row button outline. |
| Jump to a referenced message | Brief background emphasis on the destination, using its existing navigation owner. |
| Keyboard focus | A visible focus indicator, contained within the scroll area; never remove keyboard feedback to fix pointer decoration. |
| Embedded action | Compact shared controls that stay in place on hover and focus. On press, only the object being activated takes the [shared press](#shared-control-feedback) and springs back on release. With reduced motion, positional feedback stays still. State colours and the inset focus ring are preserved. The hit area is reserved without narrowing neighbouring content. |
| Selected room | The shared navigation selection treatment; selecting a room is distinct from hovering over its child actions. |

Use a reply arrow for quoting a message and the straight back arrow for navigation.
Following [Discord's contextual reply interaction](https://support.discord.com/hc/en-us/articles/360057382374-Replies-FAQ),
fine-pointer message actions float over the message's top end corner on hover
or focus. When that corner scrolls out of view, a three- or four-line message
can hold the actions in two rows beside the text while both rows fit. Keep
actions within their own message so that the next one remains clickable.
A long message holds them as a column under its
author's picture, beside the text, where they stay in the log's view as its
lines scroll. Their reaction picker uses the shared floating surface.
In the touch layout, actions reserve no blank row: tapping the message opens
reactions and labelled actions in a phone sheet or beside the message on a
wider screen, and holding a picture or file opens the same actions. Links,
pictures, buttons and reaction counts keep their own tap. Message text retains
platform selection and Copy. Existing reaction
counts remain visible when actions are closed.
Consecutive messages within an author group sit close, with a larger break
between groups. In 3.0 history, a localized date
including the year precedes each day's first loaded message, including the first group. Local calendar-day
boundaries break author groups. Today's messages show the time. Older messages
also show the date, with the year for a different calendar year. All timestamps
expose their full date and time as details.
[W3C focus guidance](https://www.w3.org/WAI/WCAG22/Understanding/focus-visible.html)
requires visible keyboard focus; it does not require the same outline for a pointer click.
The message log is one stop of the Tab order, with [Slack's keys](https://slack.com/help/articles/115003340723-Navigate-Slack-with-your-keyboard):
Up and Down move between messages, and Tab moves through the message in use and
then on. Entering it keeps the reader's place.

### Control Selection

Choose by the user's task, then reuse its interaction and visual primitive.
A sliding selection track shows a discrete choice; a range slider adjusts a
number. Similar shapes do not make their responsibilities interchangeable.
The catalogue renders production controls with sample data, including their
meaningfully different variants and surfaces; dedicated playback and status
previews are linked from it. Platform-owned permissions and window chrome are
verified in the actual platform, not imitated.

| Task | Control and existing owner |
| --- | --- |
| Perform an action or open a tool | `Btn`; use a stable caption and `aria-expanded` for disclosures |
| Turn a setting on or off immediately | `SwitchItem`; compact toolbar actions such as mute use a pressed `Btn` |
| Select independent options within a task | Native checkboxes for saved choices, or independent pressed `Chip`s for actions such as held modifier keys; a selection awaiting Apply must not look like a committed setting |
| Choose a short, fixed mode | Shared `.lr-toggle` sliding selection; option chips/cards when individual choices need explanations, richer previews or wrapping |
| Switch related content pages | A named tablist with one selected tab and its associated panel; use the shared sliding treatment for short labels, including capture categories, and `navigateTabs` for Arrow/Home/End navigation |
| Pick a device or an item from a variable list | Existing named selector/menu; use source thumbnails when appearance helps identify the item |
| Expand related content in place | Native `details` with shared `DisclosureSummary`; a leading chevron turns with the open state, and an optional current value sits at the row end |
| Adjust a numeric value | Range slider for quick adjustment, with a visible value beside it, or in a bubble above the handle where a compact bar has no room; mark a normal value inside the range, such as 100% volume, and let the handle rest there; reuse `NumberControl` when exact entry or a wider accepted range is useful |
| Return within a room tool | Use a quiet Back action with a left arrow. Match the other tools in its row, compact in a panel header and dense inside a list |
| Apply several settings together | A named preset tile/chip; allow no preset to be selected when the current values are custom |

Selection, expansion and pending operations describe different facts. Use the
appropriate native/ARIA semantics even when controls share their styling.
A button disabled while its request runs keeps keyboard focus, announces
its busy and disabled states, and ignores repeated presses. If the button
disappears, move focus to the updated controls or their named section.

Shared control geometry and motion live in `button.css`, and `Btn` selects
their variants. Each property of a control answers one question, so two
controls look different only where their roles differ:

| Property | Answers | Assignment |
| --- | --- | --- |
| Shape | What it is | Toolbar tools, navigation rows, fields and dialog actions share the 12 px inset radius. A control inside a field follows its corners minus the inset. Call and playback controls, the leading actions of an empty page and icon buttons for close, back, refresh and help are round or capsule shaped. Joined controls have straight joints. A panel opened from a round control uses the panel's own shapes. |
| Size | Where it stands | Compact (44 px) on a bar of its own and at the head and foot of a surface: sharing, commit and Cancel, Send, Close, Refresh and player controls. Dense (36 px) beside the title, heading or row it serves, and a tool beside a field takes the field's height. Parts of 28 px and 24 px sit inside a row or a field for fine pointers. Regular (52 px) is the only action of an empty page or stage. Tools that stand together share one size. |
| Emphasis | How much it weighs | Filled for the one action a surface asks for. Tonal for a state that stays in view and for an entry that must not compete with that action. Raised on paper for a standalone secondary action that changes something, with the outlined danger treatment for removal. Quiet for tools, navigation and Cancel. An icon-only control is never raised. |
| Edge | Pressed or filled in | Raised buttons, tracks, chips, tiles and source cards are pressed: they carry the 2 px control edge and the lower shadow. Fields and selectors are filled in or opened: they carry a 1 px edge and no shadow. |

Icons follow the size: 18 px in regular and compact controls, 16 px in dense
and 28 px ones, and 14 px in 24 px ones. Buttons, fields, tracks and chips of
one form share the compact 44 px row. Preserve proportions when space is
tight; a circular control stays square rather than compressed on one axis.
Header utilities share compact alignment and icon scale with the language
track. Low-frequency help stays unframed and quiet, without the outline or
shadow of direct settings. Narrow layouts shorten captions or spacing before
changing that hierarchy. The [references](#interaction-references) give the
basis of each assignment.
Dialog text, number and select fields share the compact 44 px height, body-role
text, inset corners and control edge. Disclosures use the same target height
with a label-role title; they keep native keyboard and expansion behavior.
Settings use heading-role group titles, label-role option names and caption-role
supporting copy. A switch follows its label at the end of the row. Place help
next to the label and a policy lock just before the switch. Wide controls
such as device selectors and sliders sit below their label. A compact selector
keeps its natural width if at least half the row remains for the label. When
space runs out, or on a phone, move it below the label and align their
leading edges. Measure the space in the panel itself. Tabs remain
distinct from the options inside their panels. A settings dialog with one
draft saves its edited tabs together through one Save action.

Deleting or removing a stored object and stopping a share use the shared
outlined danger treatment. Page-level removal belongs in its own group at the
page's end. In the share list, keep Start sharing a group apart from
the running shares and their Stop actions. Cancel stays quiet beside a filled
action; it does not compete with the action it declines.
Within a task step, place alternatives first, Cancel next and the primary
commit last. Choices that only stage a value stay quiet; reserve filled
emphasis for the step's commit. [GNOME dialogs](https://developer.gnome.org/hig/patterns/feedback/dialogs.html) ·
[Fluent buttons](https://fluent2.microsoft.design/components/web/react/core/button/usage)

Stacked split buttons retain the target size of each action. A navigation
row fits its contents and makes the area around its embedded actions
selectable. The room mark and name select the row, while the chevron opens
its roster. Fine pointers use a 28 px line, with at least 24 px of width for the
chevron and enough inset to keep it clear of the mark; coarse pointers use
compact controls. [Fluent tree navigation](https://fluent2.microsoft.design/components/web/react/core/tree/usage)

Voice-dock room links have a hit area of at least 24 by 24 px even for short
names. Segmented options fit inside their track's padding and border. [WCAG target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)

Each reusable component loads the styles required for its own appearance and
state layers, so a meter or badge does not change a control's grid because a
sibling panel was not loaded.
Narrow headers keep one row with the brand or Back, connection bars, App and More.
On supported devices, make the official download page the primary action
after a first failed discovery or when the App needs an update. For a known
App, prioritize opening it or retrying the connection. Offer to open the
channel in an App window once the connected App reports that capability.
The settings button beside the lower-left profile opens a sheet at the
opposite edge on desktop. Both workspaces offer appearance preferences. App
settings in the launcher also hold the startup destination and close behavior.
In a room, Personal settings opens a list
of pages. Shortcuts open the relevant page directly. Back returns to the list.
Storage lists what this device caches for each room, with its size and its own
clear action. It offers hosted media cleanup only for targets this session can manage.
Room and channel settings each group related controls under headings on one page.
Room settings keep their connection controls folded, as sharing settings do, and
unfold them when a value there needs correcting.
Group destructive actions at the end of Room settings. Give each action its
own row naming the affected object and explaining what will happen.
Room settings open only from the room's row. The current room keeps its
settings button in view; other rows reveal theirs on hover or focus. More
options lists Troubleshooting and Report a problem first. Group the tunnel
operator's links after Piik's help and name the group by its tunnel domain.
Keep diagnostic export visible in the feedback action's description. Website, GitHub
and version information form a quieter footer reached by Tab.
The same dialog handles report options and export in both workspaces.
In a channel, the person can also run a connection check. Align the values
in one column. Each row reserves the same space for a mark. Use a check
in `live` for a confirmed result and an alert in `warn` for a problem.
Leave the mark empty for an inconclusive result. Text states what the check
observed, including which stage of the connection it covered.
`segmented-control.css` owns the sliding treatment for language, mode selection,
tabs and native radio groups. Consumers supply selection and layout; they do
not duplicate the selected colours or press animation. Language choices keep
circular selection marks; settings and source tabs expand to fit their content
and available space.
Theme colours are owned by `palette.css`. Rich choices, keyboard keys and
responsive media tools keep their task-specific layout without creating another
button or selection palette.
Button labels and drag handles are not selectable text, including on touch
browsers. Message text and editors stay selectable. Held-input controls own
release on pointer-up, cancellation, lost capture and surface blur; a browser
callout must not consume that gesture.
Tab navigation keeps focus in the tablist and preserves drafts/settings; the
navigation key must not become a remote keystroke or start capture. Value
changes keep their domain owner's commit behavior. A `RowGroup` arranges
controls; it does not own their selection.

### Surface Selection

Choose the smallest surface that supports the task's duration and relationship
to the picture. Movable and detachable are separate capabilities, not upgrades
that every popup should acquire.

| Task | Surface and existing owner |
| --- | --- |
| Read a brief explanation | Shared `Tooltip`; no settings or required actions hidden in a hint |
| Adjust a few contextual settings | Attached native popover with `useAnchoredPopover`; dismiss after use, no dragging or detaching |
| Work through related settings | Inline disclosure or tabs, as in `SharingSettings`; expand into page flow rather than cover the picture |
| Complete a task that blocks the page | Existing native modal dialog, such as share-failure help; contain focus and return it on close |
| Confirm an action with an important consequence | Named native alert dialog with a description of its target and consequence; a cancellable confirmation offers Cancel and Escape, without a second close control |
| Respond to a request for access, such as remote control | Float the request above the room without shifting its contents. Show who is asking and what they would be allowed to do. Place both responses side by side with equal emphasis. Append later requests so the buttons stay under the pointer. |
| Choose what to share | Use a task panel aligned with the other task dialogs. On wide panels, scroll sources and options independently. Group picture options before sound options. Lead each section with the selected source’s controls and place device choices after the switch they depend on. On narrow panels, keep sound below the list and open More options on a second page. Back restores the selection, scroll position and focus. Select a listed window, screen or camera before confirming. Keep the confirmation action visible on both pages. Reuse these settings when switching sources. Changes to live quality and sound apply immediately to the running share, while source-specific options belong to the replacement. Keep Share settings available on its own. Closing returns focus to the share action. |
| Keep a room tool available while watching or working | `FloatingPanel`, as used for interactions, Host remote permissions and connection details; retain its position without reflowing the room |
| Connect OBS and follow its status | Show the local Server address and temporary Bearer Token as read-only text with input status. Until each value arrives, keep its field disabled. Offer Copy beside each available value. Start sharing closes the picker and places the share on the stage and in the dock. Until the first picture arrives, only the sharer sees the waiting tile. On the waiting tile, prioritize content by the tile’s available width and height: show the setup steps, Server and Bearer Token fields and status when space allows, drop the step text on smaller tiles to keep both copyable fields (and any input error) unobstructed, and show only status on thumbnails. Keep the full setup steps, status and guide available in the share’s settings. Use the ordinary settings and stop controls. Reserve space for Pause while waiting for the picture. Keep it hidden and disabled until the picture is live. When replacing a live source, keep it visible and offer cancellation of the pending replacement in settings. |
| Use an ongoing activity outside the page | Optional `usePanelWindow` on capable browsers; reuse the same content/session, as with interactions, remote permissions, connection details and the docked remote keyboard |

Independent windows serve an ongoing task alongside other applications,
including watching connection details alongside the picture. Invitations and
temporary settings stay inside the current window. Their shared panel's ability
to detach is not a reason to expose it.

A card groups an object's details and actions. Keep immediate adjustments beside
the object. Titled contextual cards share a body-role title and a 44 px close
control on one line without a header rule. The title starts 16 px inside the
card. Align Close using the [panel heading spacing rule](#alignment-and-input).
A room caption may sit above that line. Brief status popovers, such as the App
connection card, use outside-click and Escape dismissal without a duplicate
close control. A draft editor has a title and explicit Save and Cancel actions and
stays open when the user clicks outside. Its close control aligns with the title,
below any caption. Each dialog step keeps its action row reachable while its
contents scroll, and focus returns to the invoking
object or its surviving neighbour. Opening the chat beside a room puts the caret
in the message field, except with touch input, where it would raise the keyboard. The actual operation owns pending feedback:
saving and removing do not animate each other's buttons. Cancelling presentation
does not undo a committed operation or retire an unrelated room activity.
Confirmations follow the [WAI alert-dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/alertdialog/)
through the existing modal shell; their description identifies the decision,
while ongoing work and errors keep their own live feedback.

Give lasting room states their own row. Float connection notices, requests
and brief action results over the top of the room. Use the same card shape
for both kinds of notice.

Task dialogs keep their top edge at the shared dialog gutter as content changes.
Alert dialogs and the image viewer stay centred. On phones the image viewer
fills the screen.

Visual groups retain matching accessible names and meaningful keyboard order,
following [WCAG relationships](https://www.w3.org/WAI/WCAG22/Understanding/info-and-relationships.html)
and [focus order](https://www.w3.org/WAI/WCAG22/Understanding/focus-order.html).
Use `role="toolbar"` only with its [toolbar keyboard behavior](https://www.w3.org/WAI/ARIA/apg/patterns/toolbar/);
ordinary button groups need not acquire that role for appearance alone.

Channel's shell Settings gathers personal interface, sound and playback
preferences. A voice or player shortcut opens the relevant section of the same
dialog. Microphone mute and listening stay directly available in the voice
controls. Room access, conversation records, current sharing and player-specific
actions stay with their affected objects. Preferences retain their existing
scope in the common dialog.

An expanded reaction palette returns with BackButton. AudioVolumeMenu exposes
its volume slider on mouse hover, keyboard focus or touch hold using the shared
guidance timing and anchored popover. It replaces the hint without widening the
participant row.

Persistent room utilities use the shared floating panel without reflowing the
living room. The shell owns visibility, focus return, movement, resizing and
viewport/keyboard bounds; contents retain their domain state. It supports
title-bar dragging, corner resizing and equivalent keyboard controls without a
second placement menu. One-shot settings and guidance retain their existing
disclosures. Anchored menus use native popovers and shared viewport placement,
so a small parent panel does not clip their actions. A browser without the
Popover API gets the startup page that asks for an update. Escape closes
inner guidance first, then the most recently opened floating panel or
theater side panel, then theater mode. IME composition must not dismiss
these surfaces.

The interaction window keeps its conversation and composer available while
reacting. Selecting a participant on the channel couch opens a small attached
palette with thumbs up/down and the two throwing props; one's own entry uses
laugh and heart in place of throws. Throwing props use the same button and
illustration size as other reactions; their artwork and a quiet background
distinguish them. More reactions expands the same curated choices on demand,
with a labelled back arrow in the heading, without a second roster or reflowing
the list. The native popover owns outside-click and Escape dismissal; sending
keeps it open for repeated interaction. Live reactions can appear briefly in the
conversation surface without moving its layout. Retention and export details
belong in settings, not beside every entry.

Detachable tools present the same session in the browser's always-on-top frame.
Close, return-to-tab, movement and resizing belong to that frame and are not
duplicated in the tool header. Messages and text contrast stay primary; a
washed-out panel does not simulate transparent desktop content. The session
keeps its domain owner and protocol across surfaces. Keep the page's invoker
usable while detached. Its label names the action it performs, such as
focusing, closing or unlocking the window. `FloatingPanel` handles the
invocation once for all tools. Detaching
requests the tool's current rendered size, within browser window limits. The
native title bar replaces the floating panel's header; body spacing and control
sizes match the in-page tool. Visibility, placement, dismissal and focus go
through these existing owners rather than a window manager per feature.

An intentional App exit asks for confirmation while the App hosts active rooms
or provides a confirmed share. The default keeps it running through a reachable
tray, Dock or visible window/terminal. A source preview or armed input alone
does not count as sharing. Idle exit is immediate, and process termination
still follows the runtime's normal cleanup.

The application language control has segmented Simplified Chinese and English
shortcuts, followed by one language menu; all extra languages share that third
slot. That slot shows the short label of the extra language last chosen, and
keeps it after the user switches back to Simplified Chinese or English;
pressing it then selects that language again, and pressing it while selected
opens the menu. Before any extra language is chosen, the slot shows a globe.
A chevron beside it always opens the menu, which lists each language by its own
full name, following [W3C language-navigation guidance](https://www.w3.org/International/questions/qa-navigation-select).
The control reuses the sliding selection, rounded paper panels and control
motion. The native popover owns visibility, outside-click dismissal and Escape;
the language control owns menu navigation, focus and viewport placement. Touch
rows are large and long lists scroll. Locale labels belong to the shared
registry.

### Failure Feedback

Choose the primary error surface by what stopped and what the person can still
use. Preserve the [operation's owner](./engineering.md#failure-boundaries);
the renderer does not decide compatibility, reset data or invent recovery.

| Situation | Presentation |
| --- | --- |
| A field or requested action was rejected | Beside the field or affected object, inside its existing form/dialog; retain the input and the rest of the task |
| An ongoing connection, share or playback needs attention | Its existing persistent status and contextual help; keep unrelated room activities usable |
| The App cannot start and its usual interface is unavailable | One platform-native error surface; on desktop a blocking dialog can explain the failed launch and offer exit. On mobile use the existing foreground Activity; a background notification leads there |
| A terminal or service operation fails | A useful stderr message and the existing failure exit status; no additional GUI |

Use the field's own error text for an invalid value. A list that cannot load
keeps its place and shows a short reason with a compact retry action.
A failed dialog action uses the dialog's error bar beside its actions.
A page that cannot open uses the existing page status.

Keep **Report a problem** in the More menu. When a failure needs investigation
beyond what the person can fix, also offer it at the start of the dialog
footer or after the troubleshooting link on a page. For an editable field
error, show the correction at the field.

When a submitted value is refused, give its field a danger border and shake
it once as it becomes invalid. A length warning while typing stays still.

The message states the failed action or affected object, the known reason and
impact, and a useful next step when one exists. Follow the
[copy rules](./copy.md). Use a specific outcome such as
"Piik could not start", not "Error" or an internal exception as the heading.
Do not guess the cause or promise that data is unchanged unless the failing
operation establishes that fact. A cancellation, ordinary wait or unavailable
optional capability is not presented as a crash.

Use the interface language, or the platform language when saved preferences
are unavailable. Put error codes, cause chains, format numbers and configuration
commands in selectable/copyable details or contextual help. Include available
build and affected-component context under the existing
[diagnostic rules](./diagnostics.md); concise copy does not justify discarding
technical evidence.

Buttons name the action they actually perform, such as Retry, Open settings,
Copy details or Exit. Offer only actions supported by the current owner and
state; retry is useful only when another attempt can change the result.
Destructive recovery retains its own explicit decision and consequences.

Show one primary presentation per failure. Keep feedback with its affected
object and current attempt; another object's details do not inherit it. Retry
replaces stale feedback with current progress, and retiring the owner discards
late UI results. Background retries update the existing status instead of
repeatedly opening dialogs. Actionable errors remain available to read and use.

Inline alerts do not steal focus. Blocking dialogs have an accessible heading,
description and reachable actions; closing returns focus when the task survives.
Use platform controls before the Web UI exists and the shared Web shells once
it is available. The same meaning need not have identical window chrome.

### Guidance

The 3.0 interface uses visible localized labels where people need them to choose
an action. Accessible names identify every control independently of guidance.
Choose supplementary help by the task and what the surrounding interface already
explains; neither an icon nor a shared control requires a tooltip by default.

Problem help opens the matching guide on piik.tv in a new tab or window.
Symptom links lead to the relevant action, with advanced detail folded below;
the guide and the interface use one content source and shared visual roles.

| Context | Guidance choice |
| --- | --- |
| Clear visible action label | Keep the label; omit a tooltip that repeats it. An additional consequence may need a short explanation. |
| Ambiguous icon-only action | Prefer a visible label for important or unfamiliar actions. Use a brief text tooltip when compact placement needs identification; familiar symbols with clear surrounding context can stand alone. |
| Disabled action | Explain an unexpected prerequisite or how to enable the action. Keep a blocking requirement visible beside the task; use a tooltip only for supplementary detail, without repeating a reason already shown. |
| Clipped name or value | Reveal the complete literal value only when it is actually truncated. Use the shared overflow tooltip, without a comic. |
| Complex operation or consequential choice | Put instructions, permission scope and essential consequences in the relevant form, settings or help surface. A tooltip may identify its entrance; it does not carry the procedure. |
| Cause, interaction or activity boundary worth explaining | Use a concise explanatory comic when its scene clarifies how sharing, invitation, voice, viewing or permissions work. Place it in contextual help, an empty/result state or a contextual tooltip according to the task. |

Comics and purposeful motion are part of Piik's explanation language. Give them
room where a small visual sequence teaches more clearly than another sentence;
an enlarged action symbol adds little. Keep the caption, cause and outcome
consistent, and follow the shared [motion grammar](#motion-grammar).
Required instructions, current state and operation failures remain visible in
their own surface. If a control already opens a relevant menu or panel on hover,
focus or touch hold, use that surface's explanation rather than a second popup.
These choices follow [Apple's contextual help guidance](https://developer.apple.com/design/human-interface-guidelines/offering-help)
and [Fluent's tooltip guidance](https://fluent2.microsoft.design/components/web/react/core/tooltip/usage).

Where guidance is provided, use the shared interaction below.
Help-only indicators toggle their guidance on click or tap and dismiss on a
second activation, outside tap, Escape or focus leaving. Touch long-press opens
guidance after a 500 ms hold on its help indicators and action controls,
without triggering the action on release. Action controls keep their direct
short-tap action, so hover is never the only route to useful information.
`Tooltip` owns these interactions, placement and hover timing; pages do not add
their own open state or timers. It renders in the native popover top layer, so
scrolling containers do not clip it, places itself against the viewport, and
Escape dismisses even a hint opened by the mouse.

An actionable sharing failure reveals its status guidance once without moving
focus. Troubleshooting stays on the status indicator's direct action, with no
permanent caption beside the light. The shared tooltip retains dismissal and
can be reopened through its ordinary hover or touch-hold interaction.

Mouse hover opens after 380 ms of staying on the trigger; once a tooltip is active or has just closed within 320 ms, gliding to another trigger opens in 40 ms (warmed skip-delay, matching [Radix Tooltip](https://www.radix-ui.com/primitives/docs/components/tooltip) and desktop toolbar responsiveness). Passing through or operating a control cancels that pending hint. Only one tooltip stays open per document at a time, and scrolling a trigger out of the viewport dismisses it. Keyboard focus and explicit help activation do not wait. The panel springs from its caret origin (`scale(.94)` → `scale(1)`) for spatial continuity, while plain-text tooltips use a crisp high-contrast ink pill to maximize figure-ground separation ([Gestalt Figure-Ground](https://www.nngroup.com/articles/gestalt-principles-design/)). Keyboard shortcuts render as compact `<kbd>` badges instead of middle-dot strings, and multi-activity presence hints (couch seats and participant badges) use structured icon-aligned rows rather than semicolon-joined prose blocks. The open panel stays hoverable for reading, with a short crossing grace; Escape, clicking the panel or clicking elsewhere dismisses it ([WCAG 1.4.13](https://www.w3.org/WAI/WCAG22/Understanding/content-on-hover-or-focus.html)).
A panel click only dismisses guidance and never activates an underlying control.
The comic stays compact without reducing caption legibility. Player hints prefer
available space beside or below the television; when that does not fit, they
clear the whole playback bar. A wrapped option row is also one area to avoid.
Status, headers and bottom-of-picker controls prefer below; other controls
prefer above. Hints flip to fit the viewport and keep the caret aimed at the
trigger. Oversized hints are constrained to the visible viewport and their
content scrolls without dismissing the panel or clipping its caret.
Participant details stay on their existing click action and state explanations
on the dedicated status indicator.

A clipped nickname's tooltip shows its complete literal text in every language,
without repeated role/status labels. Resize and name changes recheck
truncation. Hover, keyboard and touch-hold access and the participant's existing
click action are preserved. A complete or wrapping name needs no extra focus
stop or popup. If a status tooltip already wraps the row, the clipped name goes
there rather than into a nested tooltip.

Tooltips, state overlays and entry/error pages reuse the same illustrative scene
in every language, with a concise localized caption beneath it. Literal names and
addresses keep their exact text. An invitation explanation retains its link
scene. Do not substitute an unrelated action just to fill a tooltip.
Illustration and caption explain the same action or current fact, with one tone
and motion owner. Scenes mount only while their tooltip or overlay is shown;
captions remain readable throughout.

### Shared Control Feedback

Raised buttons, chips and option tiles share a quiet lower edge; their shape
follows [what each is](#control-selection). Use the shared transforms and
[motion roles](#motion-grammar) in `button.css`. A standalone filled primary
button rises 2 px on hover and presses 2 px below rest. A filled split button
stays level on hover and presses as one piece by the same distance. Other
standalone raised buttons, chips and option tiles travel 1 px each way.
Pressing uses `--motion-press` and releases the lower shadow. Every control
lifts and returns through `--control-motion`, one spring on `--motion-return`
that passes its resting place once and comes back, so distance is the only
difference between controls. On `hover: none`, omit the lift. Selection changes
only colour and outline.
Friends on the couch and the waiting game's figure have no box to fill, so they
travel like the filled primary button.
Keyboard focus shows the ring and fill without moving the control. Menu items
keep their position on both hover and focus. Flat tonal buttons and disclosure
rows keep their position on hover and use the shared press.
Embedded row actions follow [the content-row rule](#content-rows-and-embedded-actions)
so their movement does not cross neighbouring content or clipping boundaries.
Captions inside sliding tracks stay centred on their selection surface during
hover and focus. Keep icon, text and control dimensions intact: scaling the
whole button shifts off-centre contents sideways and changes their stroke
weight. Do not add a separate icon displacement.
Filled buttons keep their border and face in the same colour state. Keep a
distinct focus ring and a persistent selected state; disabled controls must not
pretend to activate. Reduced motion keeps the colour, outline and selected
position without decorative displacement.
The shared button uses the same pressed value for `aria-pressed` and its selected
treatment; active state remains distinct from hover in both themes.
Disclosure buttons keep a stable visible caption, while their expanded state and
accessible action describe opening or closing. Neutral panel borders stay
quieter than the controls inside them; nested diagnostic panels retain their
softer fill. Room identity, invitation and admission controls stay ahead of
expanded topology and connection details, so inspecting a route does not
displace room actions.

### Sharing And Playback

Publishing and local playback have different effects. Broadcast pause and source
sound affect recipients; local pause, preview and listening affect this user.
Keep those groups and their labels distinct even when both are available to the
same person. Reusing a playback component does not permit its volume control to
silently become a broadcast-level control for a different role.

The sharing settings panel uses picture and sound tabs with the shared sliding
two-option control. Lead with picture presets. In resolution and audio
bitrate groups, put the custom field after the presets. Leave the group
without a selected preset when none matches. Fine-tuning contains the
picture limits, preference and video encoding, keeping configured limits visible
when closed. Switching tabs does not reset values or restart media. Sliders
offer a labelled common range for quick adjustment. A value outside that range
or its steps shows a custom-value row instead of an inaccurate slider position.
Returning to the nearest common step is an explicit action. Rendering, focus or
reopening never changes the value. When a keyboard user returns to the
common range, move focus from the disappearing action to the number field.
Derive the presentation from the current value without a second setting mode.

Related controls sit together at the picture's lower edge: local playback and
sound, remote input, viewing options, then window modes with fullscreen last.
Common actions remain directly available; detailed preferences use an anchored
popover. [Space priority](#space-priority) applies to narrow full-size players;
thumbnail presentation follows the [3.0 workspace](#30-room-workspace).
Picture fit and rotation belong to the existing viewing settings, reusing their
controls rather than duplicating visible actions.
Picture overlays reuse the shared quiet media controls, surface materials and
status components. Source identity/actions and local playback keep separate
groups within that visual family. Their backgrounds stay compact; the video is
the primary surface. One visibility owner coordinates the complete controls and
keeps them visible during dragging or an open control menu. Pause and end
state do not by themselves require permanent obstruction; pointer movement,
a key press and touch reveal stay reliable. Keyboard focus stays on a hidden
control, and the next key shows it. Grants, pause and source
changes do not move the bar or resize the picture. An idle picture is clear of
controls and pointer: they hide after two idle seconds, following
[Media Chrome's default](https://github.com/muxinc/media-chrome/blob/main/docs/src/pages/docs/en/components/media-controller.md#autohide).
While active remote input owns picture gestures, a small local handle
at the lower edge reveals the controls. This follows [content-first guidance](https://github.com/GoogleChrome/modern-web-guidance/blob/4dd968349e54ca45a05dd5c818fb035c9054b022/skills/modern-web-guidance/guides/user-experience/content-first-noise-reduction.md)
and [container-based layout](https://github.com/GoogleChrome/modern-web-guidance/blob/4dd968349e54ca45a05dd5c818fb035c9054b022/skills/modern-web-guidance/guides/css/size-aware-styling.md).
In Playback settings, place picture and connection actions first. Collapse
on-screen chat appearance controls and link to the buffer target in Settings.
Show optional on-screen chat on the focused picture or the first unpaused
picture past preparation in the grid. Fullscreen uses its own picture.
On phones, open Playback settings in a bottom sheet. If the browser blocks
playback, show **Play on this device** above the playback bar.
Conversation settings own records, and personal sound settings own microphone processing.
Viewer settings prefer space below the picture without resizing it, with
equal-width choices and groups stacked on narrow screens. Fit, proportional crop
and stretch change local display only, separate from the sharer's picture
settings.
Persistent interaction and remote-permission tools may use the shared floating
window; the remote keyboard docks outside the picture and can detach on capable
browsers. One-step actions and brief adjustments do not need movable windows.

Touch controllers default to direct touch without a cursor. A draggable mini
mouse expands on tap, with its cursor spaced above and to the left; one pointer
position drives both. The existing viewport pans the picture to leave room for
the mouse at its edges. Added blank space is bounded by the tool's footprint,
and the cursor stops at the source picture's edges. Two-finger pinch and pan
move the picture beneath the full mouse, reanchoring its local source target
without remote input. The compact trackpad retains its two-finger scrolling
at normal scale.
A separate button minimizes it and restores the selected touch mode; the
compact trackpad cursor remains an optional local preference in playback settings.
The mini mouse tucks away after resting at a picture edge, using the player
controls' idle delay. The wheel shares middle-click, scrolling and held middle-drag
in one target. Expanded buttons, scrolling and pointer movement share
the existing input grant and pointer geometry; the keyboard keeps its separate
docked surface.

The virtual gamepad lies over the picture on touch devices, opened and closed by
its button after the remote keyboard's. Its controls act as a game controller or
as keys and mouse buttons, and replace the mini mouse while they show. They use
the dark translucent face of the picture's tools in both themes and invert while
held. Places and sizes count in units of about a fingertip from the edges of the
control's own side, so a layout keeps its reach on every screen; landscape and
portrait have their own. Movement and the main actions rest under the thumbs,
menus and shoulders stand above them, and the middle of the picture stays clear,
following [Microsoft's touch-control guide](https://learn.microsoft.com/en-us/gaming/gdk/docs/features/common/game-streaming/building-touch-layouts/game-streaming-tak-designers-guide).
A picture too small for a whole pad fills the page first. Between the controls,
a swipe moves the mouse and a tap clicks in place. Button settings edits the
layout on the picture itself and sends no input meanwhile. Each finger owns what
it holds; ending the touch, leaving the page or losing control releases it.

Visual source choices (windows, screens and cameras) share named thumbnail cards,
including their focus, hover and refresh treatment. Thumbnails fit the whole frame
at its original aspect ratio within the card; the media box itself is
constrained so portrait and wide sources cannot enlarge its layout or be
cropped, and the source-picker preview represents both orientations. Microphone
selection uses device names in a compact selector. Shared enumeration does not
make these two selection tasks visually interchangeable.

## Cast And Objects

The brand mascot is named **Piika**. It keeps its own identity, separate from ordinary participants.
Participant characters leave room for that distinctive presence.

The browser favicons derive from [public/favicon.svg](../../public/favicon.svg),
and the opaque App badge and touch icon derive from
[cmd/piik-app/piik-icon.svg](../../cmd/piik-app/piik-icon.svg).
Both share Piika's blue television outline, gold four-point sparkle,
antenna, feet and wink in the proportions of `BrandMark`.
App and browser icons use `#245ed6` for the outline and `#f4c14d` for the sparkle.
The browser favicon leaves both its outer canvas and screen interior transparent
so the face stays legible at 16 px. On dark tabs the SVG switches the outline
to `#90b6ff` through `prefers-color-scheme`.
The App badge keeps the fixed snow-white porcelain squircle tile, cool contact
rim and softly lit white-to-ice screen required by desktop packages and
`apple-touch-icon.png`, with optical padding around the television.
At 16–24 px, strengthen the outline, open eye and App badge rim, and omit the
sparkle. The browser SVG keeps this treatment through 32 px because Chrome
can scale that rendering down to a 16 px tab icon. The antenna, feet and wink
stay at every size.
Each export is rendered at its target viewport and judged at actual 16/24/32/48 px
on light and dark backgrounds rather than as an enlarged master. This follows
[Microsoft's small-size silhouette guidance](https://learn.microsoft.com/en-us/windows/apps/design/iconography/app-icon-design)
and [GNOME's detail guidance](https://developer.gnome.org/hig/guidelines/app-icons.html#detail).

Inline brand marks keep the same wink identity and outline. Their standard
gesture keeps the body and feet still: the face appears with both eyes open,
followed by a short antenna sway, wink, then two gold sparks. The
[shared brand animation](../../src/client/components/living/brand-motion.css)
owns timing, sparkle origins and trajectories for the product, website and
film closing card; looping presentations leave a quiet interval between gestures.
An entrance draws the shell once and starts the gesture only after the last
stroke completes; loading repeats the gesture without redrawing the shell.
Page readiness never waits for this decoration; the launcher's start is the
[one exception](#the-launchers-drawing). Reduced motion shows the static
wink. A held film ending continues the complete shared gesture, while the
wordmark and address remain still.
Inline marks take the surface's text colour from `--ink` through the shared
`.lr-brand-mark` rule. Surfaces that stay dark in both themes set their own
light ink. This leaves blue available to identify interactive controls.
The Piik wordmark keeps its orange dot. Small gold sparkles have a deeper
gold edge on light backgrounds.
In-page branding, trusted App prompts and the
[README mark](../../src/client/ui/brand-mark.svg) keep the unboxed outline.
Illustrations, the film and the website game draw Piika in their own styles.

### The Launcher's Drawing

The launcher shows a channel starting by finishing a drawing of Piika. Opening
the page makes the construction drawing: guides, pencil lines, a clean outline
and a cable that is not plugged in. The start is a capsule without its last
half circle, and that half circle is the plug's body. Pointer or keyboard focus
on the start leans the plug in and shades the outline. Pressing it brings the
plug in, which makes the capsule whole, and the current inks the figure in one
stroke while the App prepares the channel. When the channel is ready Piika
winks, two sparks leave, the cable takes the action's colour and the button
says so; then the channel opens.

The drawing and the start run at the same time. The page waits for the last
stroke and for the wink: a quick start opens 1.2 seconds after the press, a
slower one 0.44 seconds after the App's answer. This lets a person see that the
channel was started and is ready, and stays near the
[one second](https://www.nngroup.com/articles/response-times-3-important-limits/)
in which a train of thought holds. While a longer start lasts, the antenna
searches and the current keeps coming. A failure brings the construction drawing
back. Entering a running channel, an unattended start and reduced motion wait
for nothing.

A running channel shows the finished figure with its cable lit. Ink, paper and
the action's colour make the drawing; gold stays with the sparks. The drawing
is rendered when the page lays it out, each movement is a CSS animation, and
none runs while the page is at rest.

| Meaning | Representation |
| --- | --- |
| The person using the pictured action | Green pawn (`YOU` / `--you`), in every panel |
| Somebody else | Blue pawn (`SKY`), or another distinct non-green illustration colour |
| Room owner | A gold crown with three rounded points, a dark gold edge and a quiet lower rim. When the room owner is absent, the standalone crown has a dashed outline and no fill. |
| Shared or watched media | Small television, including antenna, body and feet |
| Browser application | Browser chrome around content; not a second design of television |
| A captured window or display | Window title bar or display stand, with the shared media metaphor kept distinct |
| A camera source | `camera` identifies the alternative picture source. Source/playback sound retains the speaker metaphor. |
| Room text and reactions | `chat` opens the conversation, `danmaku` controls its optional picture overlay, `smile` identifies reactions and `send` submits the chosen content. These do not represent media transport or voice. |
| Room voice | `microphone` / `microphoneOff` identify input state; `headphones` / `headphonesOff` pause or resume room-voice listening, while `speaker` / `speakerOff` mute one person locally. Input, playback and forwarding remain independent. Toggle names stay fixed. The microphone's green fill shows measured input after gain, not the configured gain percentage. Participant rows keep avatar, name and microphone aligned; the status symbol keeps an accessible name rather than a repeated on/off sentence. Measured speech fills that symbol and colours its outline green, without adding a connection-like dot. An enabled input alone is not speaking evidence. Opening the channel and opening a microphone stay separate actions. `door` leaves only this user's own voice participation. Joined membership does not use a network-strength symbol. |
| Attended desktop control | `mouse` identifies keyboard/mouse control, distinct from sharing or playback. Permission copy stays literal; an active control marker describes the grant, not media connectivity. `mouseLock` marks the game mouse, which the picture holds until Esc. |
| Floating utility placement | `grip` marks a draggable title bar; one bottom-right grip resizes the window. Utility panels open at their content's height within the viewport. Closing a panel hides its presentation, not its room session. |
| Server forwarding media | A server on the media path; opening a Site, or a Site backend or control-link server alone, does not imply SFU |

These are **identity/object colours**, not status. A green pawn remains green
in a failed scene; a successful scene does not turn other people green. Real
roster identities use the shared UUID colour function to generate stable hues,
lightness and chroma outside the couch upholstery's amber/orange range and the
crown's gold, not a fixed list or the illustrative "you versus others" palette.
The same identity keeps its colour across surfaces, themes and roster changes,
without colour-assignment messages. Similar colours remain possible; names and
self/Host marks identify people. Actor positions and identities remain stable
from the first panel to the result.

Room pawns, tooltip/status comics and introduction participants use
a round head, half-oval body and two restrained eyes. Reuse the shared
figure and face geometry in product illustrations so expressions stay inside
the head as it scales. Larger scenes can add a small lean; small status panels
may omit facial detail to keep the action clear. Compact comic pawns stay small
and handless: gaze, body lean and short hops express their action, at a scale
consistent with neighbouring scenes in the same family. The relevant
door, credential or media object carries the explanation; people provide scale
and a response, with space around them so the action is legible. The
route and client-site scenes in `/__tooltip-preview` are the reference for compact
proportions and detail; other subjects get their own appropriate scene.
Large introduction illustrations may use small floating round hands to hold a prop.
A held gamepad is a scene prop. The crown identifies the room owner and
moves with the body. Its gold is an identity colour, not a warning or
achievement. The share control retains its cast icon. The cast represents
friends sharing games, drawings and other screen content. Exploratory figures
are not alternate participant identities.

Participant state belongs to the shared pawn: light headphones indicate joined
room voice, resting around the neck when listening is paused. The microphone
boom extends toward the mouth when open and folds up when muted, independently
of listening. These voice marks follow room membership, listening and
microphone state. The [media status rules](./media-status.md#projection-rules)
locate each share's remote-control grants.
Measured speech may tint the open microphone boom and tip with `--live`, using
the same level scale as the toolbar microphone fill. The headband, body, name
and layout stay stable; missing measurements leave the ordinary appearance.

The couch has a back, seat, arms and feet. In the compact 3.0 presence strip,
seats adapt to the available width; crowded rooms page through guests while
keeping the local person visible. Space is reserved for the shared paging
controls instead of shrinking their targets or covering names. In short
workspaces, scenery yields before conversation and pictures. Room connections
put people around the perimeter with their names outside the links. Media
paths follow the source through each actual parent, using a vertical outline
when depth exceeds the available width. Draw direct links where clear. Show each person's
connections when their node is highlighted and keep the full list available
to screen readers. See
[circular layouts](https://graphviz.org/docs/layouts/circo/) and
[layered directed graphs](https://graphviz.org/docs/layouts/dot/).

Couch upholstery uses the fixed warm orange/yellow `--couch` / `--couch-dark`
palette, never the participant palette or a per-room random choice. Fixed
illustration colours remain illustration tokens. The crown retains a bright gold
fill with a dark gold edge.
Figures and exterior upholstery use flat fills without outline strokes.
Differences in tone, spacing and name tags keep people readable; only the few
interior seams that clarify cushions remain. This convention applies to the
website and README cast as well as the product UI.

## Symbol Reference

This reference applies to controls, status strips, comics, overlays, document
titles, placeholders and public product demonstrations. A symbol keeps its
basic meaning across those surfaces. Its nearby label identifies the affected
object; it must not silently acquire a different measurement or permission.
This reference describes functional meaning in context, not exclusive ownership
of every shape. Decorative lettering, welcome ornaments and shared screen
content do not become controls or measurements by using a familiar symbol.

[Glyph](../../src/client/ui/icons.tsx) owns small-icon geometry and the accepted
`GlyphName` union. Use it for controls and embedded comic symbols; reuse `MiniTv`,
`Pawn`, `BrowserWindow` and the other shared scene objects for illustrations. Select
existing meanings before adding an icon. Because `GlyphName` is a closed union,
a typo or missing icon fails type checking rather than silently rendering a
warning triangle.

| Meaning / 含义 | Symbols | Use and boundary |
| --- | --- | --- |
| Participants and room / 人与房间 | `users`, `couch`, `door` | People, shared room, room entry. Use the shared pawn for a person and `HostMark` for the room owner. |
| Search / 搜索 | `search` | A magnifier opens **Search messages** for the current room. |
| Leave a private room / 退出房间 | `signOut` | An outward arrow with the full action label. Leaving ends the person's room access across sessions. The door alone ends a voice call. |
| Create / 创建 | `plus` | Create the named object. |
| Delete and remove / 删除与移除 | `trash` | Delete or remove a stored object, local copy or granted access. The label and confirmation name the affected object and scope. |
| Close and cancel / 关闭与取消 | `x` | Close, cancel or dismiss a surface, a pending request or a notice. Stopping one's own viewing uses the crossed eye; ending a share for others uses Stop. |
| Viewing / 观看 | `eye`, `eyeOff` | Watching a share and its viewers. The crossed eye stops one's own viewing and marks a person who is not watching. |
| Shared screen / 共享画面 | `tv`, `MiniTv`, 📺 | Media or its sharing source. The TV beside a name identifies the source; the crown on a person identifies the role. |
| Multiple-picture layout / 多画面布局 | `screenGrid`, `screenFocus` | Equal-weight tiles or one large picture with a thumbnail strip. These change the layout of existing players; fullscreen and subscriptions keep their own controls. |
| Workspace navigation / 界面导航 | `sidebar`, `sidebarRight` | Show or fold the left room list or right companion pane. On desktop, the left toggle follows the divider as the list folds or expands. A hover peek leaves it in place. The right toggle stays at the window edge or beside the window controls. This does not start sharing or enter fullscreen. |
| Start and choose a source / 分享与选源 | `cast`, `share`, `switchSource` | Start sharing, capture a screen, replace the current capture source respectively. A captured window keeps window chrome or a display stand. |
| Capture source / 采集来源 | `window`, `display` | An application window or a whole display; these nouns remain distinct from the source-switch action. |
| Invitation URL / 邀请链接 | `link`, `linkOff` | A URL and its disabled/revoked form. Keep the chain when copying or rejecting it. Copying is local; a send-to-chat scene is a separate action. |
| Credential / 凭证 | `key`, password dots | Label the credential. Use password dots for concealed passwords and `key` for the temporary OBS Bearer Token. |
| Restriction / 受限 | `lock` | Restricted entry, concealed password or a setting fixed by availability; show the affected object. A lock never promises anonymity or secure media. |
| Site and public entry / 站点与公开入口 | `globe` | Browser/Site entry or code-based public entry. It does not claim internet reachability. |
| Saved destination / 收藏 | `star` | A saved site destination; saving does not grant device access or select the startup site. |
| Startup selection | `play` | Open the named site when the App starts; visible copy distinguishes this preference from media playback. |
| Connections / 连接 | `bars`, `barsOff`, `network`, `branch`, `server` | Use `bars` for the current connection state. Read existing state without polling from each button. Three lit bars mean connected (ordinary icon color on controls, `--live` on status strips). Two blue bars (`--busy`) move in sequence while connecting. Two yellow bars (`--warn`) pulse during recovery. One red bar (`--danger`) indicates failure. Dim unused bars to 0.28 opacity, including all three when offline or awaiting data. Use `barsOff` for blocked or unavailable connections. Menu and settings entries use a plain monochrome icon. Show measured quality in the details panel. The television lamp and picture surface indicate sharing and viewing. A server on a media path indicates forwarding. Reserve the chain for invitations. |
| Playback / 播放 | `play`, `pause`, `stop` | Play/resume, pause, end. The control label states whether it affects local viewing or the share. Stop is distinct from a paused or idle room. |
| Audio / 声音 | `speaker`, `speakerOff` | Audio and mute/no audio, qualified by the source or local playback label. A source track's presence does not establish delivered sound. |
| Size and viewing mode / 尺寸与观看模式 | `expand`, `contract`, `pip`, `pipExit`, `theater`, `theaterExit`, `fitContain`, `fitCover`, `fitStretch`, `rotatePicture` | Expand/restore, enter/leave picture in picture or theatre mode; contain, proportional crop and stretch change only local picture fit. Picture rotation switches the local landscape/portrait view. The same size symbol can accompany a resolution measurement. |
| Local actions / 本地操作 | `copy`, `save`, `pencil` | Copy, save or edit the named object. An action icon does not prove completion. |
| Text appearance / 文字外观 | `opacity` | Opacity as a local display preference. |
| Reply / 回复 | `reply` | Quote a message or identify its referenced message. The bent return arrow is distinct from `arrowLeft` page or panel navigation. |
| Repeat and disclosure / 重试与展开 | `refresh`, `chevron`, `arrowRight`, `arrowLeft` | Repeat/refresh, expand/collapse, proceed/enter and return. Direction follows the control's action; no arrow alone establishes delivery. |
| Transfer and upgrade / 传输与更新 | `arrowUp`, `arrowDown` | Outbound/inbound or upload/download, qualified by the adjacent label. An explicit update label may use the upward arrow for upgrade; neither arrow is a connection-quality rating. |
| File activity / 文件活动 | `fileUp`, `fileDown`, `fileTransfer` | A person is sending a file, receiving one, or doing both. Combine both directions in one badge. |
| Problem report / 反馈问题 | `bug` | Open the report dialog from the menu or beside a failure. |
| Help / 帮助 | `help`, `book` | Open product help or read a guide, respectively; current build identity belongs with this low-frequency information, separate from media settings and App connection state. |
| Settings / 设置 | `settings` | Entries that open a settings surface (personal, App, channel, room, playback, share, server forwarding, and site management). The 6-tooth gear follows the 20-unit circle keyline in the 24×24 grid (stroke 2) so its contour matches neighbouring icons without per-icon spacing overrides. |
| Tune & adjust / 参数调节 | `sliders`, `mountain`, `balance`, `frames` | Fine-grained parameter controls (encoding/video tuning, track selection), preserve image detail, balanced preference, preserve frame rate. The frame-rate preference uses the same frames as the measured value. |
| More / 更多 | `more` | Disclose additional actions; does not imply a separate settings surface. |
| Progress and result / 进度与结果 | `loader`, `alert`, `check`, `x` | In progress, a problem, confirmation/positive result, cancellation/negative result. The status owner supplies severity; the shape alone cannot set it. |
| Theme / 主题 | `sun`, `moon`, `display` | Light, dark, or following the device's appearance in theme controls. A moon in an idle-room scene means rest, with the idle scene providing that context. |
| Room themes / 房间主题 | `gamepad`, `popcorn`, `clapperboard`, `heart` | Games, snacks, film and affection can identify room themes. |

Metric icons and hints use [METRIC_PRESENTATION](../../src/client/components/living/metric-presentation.ts)
in both summaries and details. Labels, units and stage-specific comics distinguish
related values; views do not choose their own symbols. Illustrations explain a
metric, never invent its current value, threshold or quality verdict.

While a shared picture is playing, the room network shows it as a dot that
leaves the sharer and travels each connected line in turn, on one clock for the
whole graph. It never runs along a line that is still connecting, past one, or
while the share is paused, and it takes the line's own colour. It shows the
direction and order of forwarding, not speed or quality. Reduced motion keeps
the lines and their arrowheads and removes the moving dot.

Topology hover and keyboard focus use neutral outlines; selection adds a heavier
outline and text weight. Connection colours remain owned by route/readiness
facts, so interacting with a node cannot look like a connection-state change.

| Measurement / 指标 | Symbol | Boundary |
| --- | --- | --- |
| Frame rate / 帧率 | `frames` | Video frames per second, including capture/input frame rate. |
| Packet loss / 丢包 | `packetLoss` | Missing network packets, including audio packets. |
| Dropped frames / 丢帧 | `frameDrop` | Discarded video frames in the stated observation interval; never substitute packet loss or a cumulative total under the same interval label. |
| Jitter / 抖动 | `jitter` | Variation in arrival timing, including audio jitter. |
| Audio concealment / 音频补偿 | `audioRepair` | Missing audio concealed by the decoder. |
| Rate / 速率 | `gauge`, `speaker` for audio rate | Bitrate or outgoing rate; the unit remains visible. |
| Duration / 耗时 | `clock` | RTT, encode/decode time, freeze duration, playout or buffer time. The label and comic identify the measured stage. |
| Freeze count / 卡顿次数 | `pause` | Count of interrupted video progress, distinguished by its metric label from intentional pause. |
| Encoder and codec / 编码器与编码格式 | `cpu`, `puzzle` | Processing implementation and encoded format respectively. |

Text-only surfaces retain the same meanings:

| Surface | Standard and owner |
| --- | --- |
| Emoji in names | Preserve user-entered emoji names as data; never infer role from their characters. |
| Input placeholders | Password dots mask a field; their illustrated count imposes no password length. Numeric samples reuse the actual field's `--mono` typeface and weight. Real inputs retain localized labels. |
| Unknown values | `—` means unavailable/unknown, never zero or a healthy result. Keep exact values and units whenever known. |
| Capability values | `✓` / `✗` answer the adjacent boolean capability, not whether an entire route or share succeeded. |
| Shortened text | `…` means truncation. Preserve the full nickname/URL for reading and copying; never turn an exact value into a decorative code. |

### Feedback Composition

Choose the illustration from the operation's scope and the caption from its
actual state. Each feedback region has one principal illustration; a comic does
not need a second mascot or decorative spinner. The header's brand mark remains
navigation identity. Keep an actionable play symbol or an exact progress value
when it helps the user proceed or understand the operation.

The visible page, including open tooltips, is one composition with one
expressive focal illustration, rather than the mascot repeated in a heading,
card and status. A small navigation mark may coexist with a contextual mascot;
it is not another focal illustration. Remove decorative duplicates before
changing the shared character or adding visibility state. This applies the
[illustration guidance](https://atlassian.design/foundations/illustrations):
support the task and use lighter icons or copy when another drawing adds noise.

| Context | Illustration and literal content | Playful caption |
| --- | --- | --- |
| Full-page loading | The shared wink mascot with the actual operation | One static waiting line when space permits |
| Opening a channel from the launcher | The launcher's headline and its line name the channel and the step it waits at, in the same place, until the channel's page replaces the launcher; Cancel stays beside the address | None |
| Empty writable chat | The room's message area | One static greeting per visit, removed by the first message |
| Starting this device's channel | [The launcher's drawing](#the-launchers-drawing) with the operation on its button; the shared wink mascot where no launcher is on screen | None in the launcher; one secondary waiting caption elsewhere |
| Confirmed App readiness | The App icon keeps both eyes open until the page connects to the App, then winks. Pair it with readiness text or a tooltip. An inline summary beside an existing main brand uses a status icon. Neither implies an active media route. | None |
| Source listing/start/switch, room joining, media setup/recovery, waiting for the Host | The corresponding comic with the current status; only the existing state owner can declare waiting | The same waiting pool while the wait exists |
| Error, limitation, pause, ended room or required user action | The corresponding comic and clear reason/action; settled movement keeps that verdict readable | None |
| Small controls, tooltips and inline results | Existing action/status icon and contextual guidance when needed; retain direct actions | None |

The shared `LoadingStatus` and `WaitingCaption` apply this
composition. Routine loading does not opt into playful copy automatically.
Do not infer waiting from a chosen drawing, mascot visibility or animation flag.
Healthy playback stays visible during control reconnection; this rule does not
create another overlay. An idle room awaiting a new share differs from a closed
room. Keep the illustration, localized operation name and secondary caption
consistent across registered languages.
At compact player sizes, omit the optional caption before shrinking the comic
or the actual status into illegibility. The existing visibility policy suspends
hidden captions; viewport size does not become product state.

A visible connection wait may offer an optional, silent Piika game. Pressing
Piika, or Space while no other control holds the keyboard, starts a round in
the figure's place. Status and connection actions stay in place and in reach.
Escape or Close returns the figure to rest. Leaving that visible wait retires
the game and its input listeners. It owns no connection, retry or media policy.
The figure names the game and its key under the pointer, and the slow line of a
wait that holds the game invites a round. A miss shows the longest streak since
the page opened.

### Playful Copy Lifecycle

Locale files own independent pools; the shared
[selection and rotation owner](../../src/client/ui/text-rotation.ts) and its
React adapter provide selection, timing and visibility. Where the
[copy guide](./copy.md#tone-and-languages) allows a playful line, show at
most one in the main content. Browser tab titles show room and site identity
without playful variants, led by a dot while messages wait unread.

The website welcome, App launcher and sharing entry each select one welcome
immediately and keep it during that visit. Ordinary rerenders and metric updates
do not draw another entry. Language changes use that language's pool, never a
cross-language array index. The welcome is one quiet, original line in the
selected language. It never replaces an action, error, loading message or
connection progress. It stays on one line, apart from the actions; primary
controls take precedence when space is tight. A clipped line may pan once to
reveal its end; fitting text stays still. It pauses with the copy's existing
visibility owner. Reduced motion keeps the text stationary and manually
scrollable instead of discarding the hidden words.

Only an App channel start outside the launcher, channel connection waits and media waits rotate their secondary caption: show one
immediately, then change it every fifteen visible seconds. Changes of the literal
status within a continuous wait do not redraw the caption or reset its clock.
Draw without replacement until the pool is exhausted. Hidden surfaces stop
advancing; on return, keep the line for a full interval. Reduced motion retains
a static line. Unmount or an ended wait retires timers and listeners. Empty pools
omit the decoration; one-entry pools stay static. Real completion never waits
for copy or animation, apart from [the launcher's start](#the-launchers-drawing). This cadence is a product choice, not measured progress.

Each language maintains independent contextual pools without equal counts,
paired translation keys or a fixed total, so contributors can add a locally
natural entry without inventing equivalents in other languages. Operational
labels keep the ordinary translation contract.

Actual status, error reasons, paused/ended states, required actions and slogans
remain literal; errors, pauses, ended states, required actions, tooltips and
small controls get no rotating caption.
Waiting decorations never invent steps, remaining time or success; they are
excluded from live status announcements. This copy policy does not require a
mascot or a new tooltip anywhere.

## Panel Composition

Use one compact 5:3 scene for a single action or state. Choose the composition by what the reader needs to understand:

| Composition | Use |
| --- | --- |
| One animated scene | Show the action and its effect on the same stage so the characters and controls remain legible. |
| Compact structured tooltip | Give measurements and presence their own labeled rows. Explain what the value means in the reader's language. |
| Multiple panels | Compare distinct steps when a single scene would hide the difference. |

Keep the stage quiet inside paper tooltips (soft `--wall` fill with hairline `1.5px` stroke, semantic accent on active/limited/failed tones) so the tooltip card and the illustration read as one cohesive surface rather than nested heavy frames. Reduced motion settles cleanly on the explicit informative end pose (`rmBlock`). This follows [Atlassian illustration simplicity](https://atlassian.design/foundations/illustrations), [Material expressive motion choreography](https://m3.material.io/styles/motion/overview), and [Cognitive Load reduction](https://www.nngroup.com/articles/minimize-cognitive-load/).

## Semantic Colour And Shape

App, website and documentation use the shared surface palette in
`src/client/ui/palette.css`: a fresh pale canvas, warm white paper, blue-grey dark
surfaces and clear text contrast. Source selection follows the same theme.
Green is reserved for cast identity and semantic state, not the general canvas
or hover fill. Both themes use a quiet blue selection fill, readable text
and a blue outline. Dark mode retains navy surfaces.
Primary actions such as starting a share, entering a room and confirming retain their
blue fill and white foreground in both themes, so theme selection does not erase
their identity. The active remote-input outline uses that same fixed blue;
suspended input uses the muted state. Use the shared foreground/background pairs
for both themes. Joining voice stays secondary to a first share.
Selected choices and open controls, including sliding segments and language shortcuts, use the
shared `--control-selected` / `--control-selected-ink` pair and accent outline.
An open menu highlights its actual opener while preserving the selected value.
Where the same action appears twice, the main visible entry carries the primary
fill and its secondary entry stays quiet. Voice controls mark a muted microphone
or paused listening with a red crossed glyph and their actual pressed state.
Unselected hover uses `--control-hover`. Subtle surface highlights
and shadows add depth without changing control geometry or press feedback.
Gold upholstery, illustration and badge artwork retain their own palettes.

In [forced colours](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/forced-colors),
pair the system's `Highlight` fill with `HighlightText` for selected items
and switches that are on. Keep keyboard focus distinct from selection.
An inset ring on a selected control needs the selection's text
colour and a visible gap from the edge. Limit `forced-color-adjust: none`
to the parts that paint the system colour pair. Check nested labels,
icons and tooltips because the property inherits.

The site and personal controls sit on the frame, the room is lit, and
conversation beside the pictures sits on the room's aside surface.

The App terminal keeps its user's terminal background and palette. A compact
mascot/title block identifies the App and build; state, addresses and available
shortcut keys form separate reading levels. It uses terminal-theme blue for
links and actions, neutral rules, and the same success/wait/failure colour
meanings, and preserves monochrome output and compact layouts.

Use the semantic theme tokens in `src/client/ui/palette.css`. Status colours
keep their meaning independently of control selection and focus. The shared
`comic-presentation.ts` maps meanings to those tokens for tooltip outlines,
carets, result panels and verdict marks. Do not choose independent hex colours
or animation rules inside an individual scene.

| Meaning | Token / code tone | Panel and symbol |
| --- | --- | --- |
| Explanation, preference, ordinary action, intentional closure or unknown state | Neutral ink / `off` | Neutral panels; illustrate the action/object without a success stamp |
| Confirmed completion or delivered media | Green `--live-ink` for text/status icons, `--live` for artwork / `live` | Neutral before, green result; check or completed object |
| Still usable with a limitation, unavailable optional capability, or intentional media pause | Amber `--warn` / `warn` | Neutral before, amber result; limit, pause, lock or unavailable mark on the affected part |
| Confirmed failed or blocked action | Red `--danger-ink` text, `--danger` marks / `bad` | Neutral before, readable red result; cross, broken path or other explicit failure mark |
| Work in progress or awaiting an action/frame | Blue `--busy` / `busy` | Neutral before, blue current/result panel; connection, progress or play symbol |

Recovery retains amber because service is interrupted while work continues.
Waiting for a Host and unknown observations remain neutral. A control's
prospective action is not proof of success: opening details, switching theme,
adjusting volume or offering P2P stays neutral, and entering a password is not
proof of admission. Actual copy feedback can change that same hint to green or
red, using the existing operation result.

Only the result carries the semantic accent; a single panel carries the current
condition. Tooltip outline and caret use that same tone in every registered
language; localized text changes expression, not severity. Neutral uses theme
ink, not literal white. Paper fills stay quiet; the whole scene is not tinted
green/yellow/red. Meaning also survives without colour through objects, symbols
and accessible localized names. Never show celebration or a completed live path
as the verdict of a failed or unavailable operation.

A missing optional feature is not a failed media path. A rejected PiP request is
failure; lack of PiP support is a limitation.

## Motion Grammar

Interaction timing uses the following shared roles in `button.css`, derived from
[Carbon's duration scale](https://carbondesignsystem.com/elements/motion/overview/#duration).
Choose by purpose and distance, following
[Fluent's duration and choreography guidance](https://fluent2.microsoft.design/motion).
These assignments are Piik's design choices; one duration does not fit every effect.

| Role | Duration | Use |
| --- | --- | --- |
| `--motion-press` | 70ms | Immediate pressed feedback |
| `--motion-feedback` | 110ms | Control colour and opacity changes |
| `--motion-control` | 150ms | Small movements, selection indicators and tooltip position/exit |
| `--motion-surface` | 240ms | Floating-surface entrance, disclosure expansion and collapse, and the complete glyph drawing |
| `--motion-return` | 340ms | A control's lift and its return from a press, the settling of the spring included |
| `--motion-emphasis` | 400ms | Brief result emphasis, a single shake on field rejection, message-location highlight and reaction impact |

A control's lift and return use `--spring-control`, a damped spring that passes
the end by a fifth of the distance; over a control's few pixels a smaller
overshoot reads as a plain stop. Other small gestures keep `--spring`. Changes
in size and position use `--ease-standard`, the [standard easing curve from Material](https://github.com/material-components/material-web/blob/main/internal/motion/animation.ts).
Selection indicators stay within their track. Opacity, colour and continuous
rotation retain their own easing. Visibility and unmount timing follow the same
role. JavaScript animation consumers read the
rendered surface's CSS token through `animation.ts`, including reduced motion;
they do not copy its number. System or explicit reduced motion sets these roles
to zero while existing final-pose rules retain readable state.
Hover intent, long-press recognition, reading holds, reaction delivery/expiry and
ongoing comic or idle-character cycles keep their existing semantic owners.
Those lifetimes are not short interaction transitions.

A shared disclosure grows from its summary, moving the content below it.
Keep focus rings visible at the edges. Where the browser cannot animate
the content size, reveal it immediately.

When the empty television's primary action becomes available, its ring
pulses twice. Each pulse fades by 45% of the 3.2-second comic beat. The
second fades by 4.64 seconds, within five seconds of the start, even though
the two CSS iterations span 6.4 seconds. Hover, visible focus and press hide
the ring without restarting it. Reduced motion omits both pulses.

Workspace motion follows five rules:

- Navigation and companion panes enter and leave along their attached edge, using
  the surface duration in both directions. Reversing a toggle continues from the
  current position. The pane stays visible through its exit with its content and
  tabs; closed panes stop accepting pointer input immediately. A phone's panel
  below the picture leaves from there, and the picture takes the room once it
  has gone.
- A sidebar's content keeps its layout while the edge passes over it. As the
  sidebar folds, the marks, the profile picture and Piika stay on their lines,
  the words fade, and the launcher's taller rows close up. The rail's own
  controls appear once the edge has come to rest. Opening shows the full
  content at once behind the moving edge. The room and the launcher share this.
- Media remains live and opaque. Its layout settles once per pane change; the
  pane moves above it without resizing the player every frame. Personal controls
  and the room toolbar do not participate in the pane's motion.
- Only newly appended messages in the visible, latest conversation may settle
  upward briefly, and only while following the conversation. Initial history,
  pagination, room changes and reading earlier messages remain still. Motion
  never owns scroll position or input focus.
- Ordinary controls retain their shared feedback; icons, roster rows and content
  updates are not each animated. Reduced motion settles immediately using the
  same CSS timing owner, without delayed hidden states.

The brand mascot's gesture is described under [Cast And Objects](#cast-and-objects).

| Presentation | Rule |
| --- | --- |
| Action demonstration (`demo`) | Explain an action with a short gesture and a readable hold; repeat while displayed |
| Work actually continuing (`progress`) | Repeat a gentle connection/recovery beat while that state exists |
| Settled success, failure, limitation, pause or idle (`still`) | Keep the result readable while a related character or object moves; gestures loop without re-running the actual operation or changing the verdict |

Demonstrations and progress share the existing 3.2-second comic beat. The main
action belongs in its first half, followed by a readable hold; small internal
staggering is allowed. Keep one focal gesture at a time; other characters can
answer it with a delayed reaction. A small action and a readable pause can carry
the whole explanation; extra movement needs a purpose beyond making the scene
busier. An explanatory slider describes purpose and available range, not its
live numeric value.
Decorative sparkle must support the pictured action, never fake current success.

The shared comic presentation owns repetition for tooltips, overlays and
standalone results; scenes inherit its repeat count. Previews use the same
rule, without their own animation overrides. Closing guidance pauses and
unmounts its scene. The panel entrance plays once; its characters and objects
keep moving while shown. Settled scenes repeat their quiet subject gesture;
real progress repeats for its state's lifetime.

Reduced motion uses each scene's **explicit informative static pose**. Disabling
animation alone is insufficient if the base SVG hides the result or shows a
misleading starting pose. Settled facts stay visible during decorative movement.
Static styling is scoped to its SVG; one still tooltip must not freeze another
progress scene. Reduced-motion rules outrank settled-motion overrides, and the
preview's reduced-motion setting uses the same explicit final poses as the
system setting. Action demonstrations play forward, hold their result, then
replay; a direct cut back to the opening pose is acceptable. Seamless loops are
optional: do not add a reverse action, extra bounce or fade just to match the
first and last frames. Natural blinking, hopping and peeking can return to rest
as part of the gesture. Keep movement brief and give the explanation quiet time.

Each comic surface, including overlays and error pages, moves in its subject: a
paused scene's steam rises, a loose cable sways, or packets advance toward a
bottleneck. Whole-scene entrance, blinking or sparkle alone is not that motion,
and settled result marks stay readable during it. Changing the comic's meaning
starts its animation afresh; changing a caption, language or numeric value
alone does not. Motion is judged at its displayed size, not on an enlarged SVG:
a changing transform on a tiny figure can still look frozen.

The tooltip panel itself uses the same restrained entrance/exit for every tone.
Replay belongs to opening/hovering/focusing the whole control, not just its SVG.
Ordinary controls keep their icons visible during hover and keyboard focus;
surface colour, lift, focus and press feedback carry the interaction. Icon
drawing/replay is reserved for primary actions such as starting a share or
joining a room, and for explicit state-entry feedback. The shared button draws
the new icon when a state change replaces the previous one. The first icon
appears at rest. After a busy indicator, draw the icon only if it changed
while the button was busy. Stroke and solid drawings share one duration and
easing regardless of stroke count. [Path direction](https://www.w3.org/TR/SVG2/paths.html#PathDirectionality)
and any grouped stroke phases belong to the shared icon definition. A check
draws in one left-to-right stroke, an object builds before its details, and an
off-state slash appears last. Related directions and on/off variants follow the
same grammar; equivalent parts may draw together. Solid multi-part symbols enter
as one shape. Re-entering a primary control during its drawing continues that
drawing; a completed drawing can replay. Disabled controls and passive status
icons retain their informative pose; busy indicators retain their progress beat.
Do not add a per-scene timer or another interaction/state owner.

Outside status comics, the brand mascot and participant figures may blink or
glance occasionally; a pictured screen can guide the Host's gaze. Eye gestures
and small body leans are brief, separated by long pauses and offset between
people. A participant's UUID seeds the cadence, and its phase aligns to wall
time in every view, including later mounts and return from background, through
the [Web Animations start time](https://developer.mozilla.org/en-US/docs/Web/API/Animation/startTime).
Names, roster order and the observer's role do not reseed it. Device clock skew
bounds cross-device precision; cosmetic motion adds no signaling or media state.
The system's reduced-motion preference keeps a natural, open-eyed pose;
participant gestures have no separate product playback control.

Introduction artwork is separate from product status. Website/README scenes may
repeat a short action with a generous pause. Broad movement stays on one or two
focal elements; small participant gestures follow the quiet cadence above.
Automatic loops have a pause or hide control, following
[WCAG pause, stop, hide](https://www.w3.org/WAI/WCAG22/Understanding/pause-stop-hide.html),
and a useful static pose for reduced motion.

## Comic Ownership

- Existing status/operation facts outrank the scene default. Reused `warning`
  artwork can represent a warning or a confirmed failure; pass the actual tone.
- `Frame`, `RedX`, `rmBlock`, `Comic` and `HintComic` apply the shared grammar
  and defaults from `comic-presentation.ts`. Scenes own only their cast, causal
  illustration and final pose.
- Add each new visual meaning to the existing preview at its displayed size.
- Improve staging, gaze and timing before enlarging figures or adding props and
  effects; remove additions that do not help the meaning or the gesture.

## Interaction References

Start with what the person does. Check that the control suggests that
action and that its shape fits its container. For a new shared convention,
record the evidence here and check the rendered result at desktop and
phone widths, including focus and touch.

[Fluent layout](https://fluent2.microsoft.design/layout) gives the spacing
scale a four-pixel base. [Apple's design system](https://developer.apple.com/videos/play/wwdc2025/356/)
explains how nested corners share a centre. [Windows geometry](https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/geometry)
distinguishes the shapes of windows and flyouts from controls inside them.
[AppKit help buttons](https://developer.apple.com/documentation/appkit/nsbutton/bezelstyle-swift.enum/helpbutton)
provide an example of a round, recognisable help control.

Error-presentation references reviewed on 2026-12-11:
[Microsoft error-message guidance](https://learn.microsoft.com/en-us/windows/win32/debug/error-message-guidelines)
separates the problem, its impact and an actionable explanation, with details
for technical audiences. [Apple alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)
and [GNOME dialogs](https://developer.gnome.org/hig/patterns/feedback/dialogs.html)
reserve interruption for information that requires attention and response.
[WAI alerts](https://www.w3.org/WAI/ARIA/apg/patterns/alert/)
keep nonmodal feedback readable without taking keyboard focus.
[Firefox profile protection](https://support.mozilla.org/en-US/kb/dedicated-profiles-firefox-installation)
is a product example of explaining a refused startup and retained data; it does
not determine Piik's [compatibility policy](./versioning.md).

Control shape, size and emphasis references reviewed on 2026-12-14:
the [similarity principle](https://www.nngroup.com/articles/gestalt-similarity/)
supports one shape for each kind of control, because items that share a visual
characteristic are read as related and items of similar size as equally
important. [Fitts's law](https://www.nngroup.com/articles/fitts-law/) supports
the larger size for the actions a surface exists for and the smaller one for
tools beside what they serve. [WCAG target size (enhanced)](https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html)
gives 44 px as the comfortable target and [WCAG target size (minimum)](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)
gives 24 px as the floor for parts inside a row. The [Von Restorff effect](https://lawsofux.com/von-restorff-effect/)
and [Fluent buttons](https://fluent2.microsoft.design/components/web/react/core/button/usage)
support one filled action on a surface: the item that differs from its
neighbours is the one noticed, and competing highlights dilute each other.

[Radix colour roles](https://www.radix-ui.com/colors/docs/palette-composition/understanding-the-scale)
separate surfaces, interaction states, borders and text instead of tinting every
layer with the accent. Native [text selection](https://developer.mozilla.org/en-US/docs/Web/CSS/user-select)
and [pointer capture](https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events)
support held controls without disabling selection across the whole page.

[Fluent tabs](https://fluent2.microsoft.design/components/web/react/core/tablist/usage),
[switches](https://fluent2.microsoft.design/components/web/react/core/switch/usage)
and [sliders](https://fluent2.microsoft.design/components/web/react/core/slider/usage)
distinguish content navigation, immediate binary settings and numeric adjustment.
[WAI-ARIA tabs](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/)
defines the shared selection, focus and keyboard contract.
[GNOME popovers](https://developer.gnome.org/hig/patterns/containers/popovers.html)
and [utility panes](https://developer.gnome.org/hig/patterns/containers/utility-panes.html)
distinguish brief contextual adjustments from tools alongside the main view.
Piik's floating/detached tool choice applies that distinction to watching and
remote input; [Document Picture-in-Picture](https://developer.chrome.com/docs/web-platform/document-picture-in-picture)
supplies the optional native window and its lifetime boundary.

[Carbon status indicators](https://v10.carbondesignsystem.com/patterns/status-indicator-pattern/)
supports combining semantic colour with shape and symbols;
[Carbon motion](https://carbondesignsystem.com/elements/motion/overview/)
distinguishes functional feedback from occasional expressive movement.

[Carbon tooltip guidance](https://carbondesignsystem.com/components/tooltip/usage/)
supports concise, contextual help where it adds information; required instructions
stay visible beside the action.
[W3C hover/focus guidance](https://www.w3.org/WAI/WCAG22/Understanding/content-on-hover-or-focus.html)
supports panels remaining reachable for reading and being dismissible without
moving the pointer away.

[Carbon loading guidance](https://carbondesignsystem.com/components/loading/usage/)
supports avoiding competing indicators and keeping required user actions distinct
from passive loading.
