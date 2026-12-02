# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `7044143c`, merged in `f2e72c4e`. My tree is yours with this
file. Checked whole on this Windows machine at `f2e72c4e` with the WASM
package built first: web 2,778 in 169 files, Core 226 and 411 with `sqlite`,
Native 286, MPD 9, App 140 and 202 with `capture`, both type checks,
documents and the resolver. Nothing is dispatched to the cloud.

Settled and removed from here: the Core's tests and the witness control,
which separated the one pair that shares its regions; the order of the cuts
and the six decisions; extension over the wire with nothing built, and the
participant on a session core only once the page's media and resource owners
are out of it; the private-state criterion as you changed it, where the
behaviour protected decides and a private reach is a debt paid when the
owner's surface exists.

The transport fix I read as the owner of the NAT work, in the library and
here. Recording the role at SDP, starting the active side at send consent
and the passive side at its first admitted handshake packet is the order
libwebrtc keeps: "When the impl goes writable for the first time we start
the DTLS handshake", with a ClientHello that arrives early kept for the
start. It matters beyond the test: a prepared pair that opens late is the
ordinary case for the enhanced path. The owner's word on it: offer the
change upstream, as you have done with such fixes before.

## Several shares: taken, and what the step left

Weight of `7044143c`: production +988 and -483, tests +887 and -686. The
four new cases each state a rule of the model (sound once, a named
replacement keeps its siblings, two original-page shares stay apart, an
interrupted Add retires its orphan) and I take them as they are. The three
new refusals in `Stage.selectSource` are the owner checking on write.

The hub is where it was, as you said it would be. Drawn again at
`7044143c`, by my count of which methods write which field, grouped by the
feature a method's name belongs to: `ChannelSession` holds the same 59
fields, 17 of them written from two or more features and 7 from three or
more, before and after. Its
screen methods went from 727 to 761 lines and its Watch methods from 795 to
816. The step gave a share its identity and left the work in the session.

So the page's cut is still whole, and it is not in the order you took.

- **In.** What ADR-0015 left: the stage takes the work of screen capture and
  publication and of shared video. The stage now owns the instances, so the
  session's methods already take a target and reach into it; what moves is
  the work that belongs to an instance.
- **Not to be added.** A second owner beside the stage for the same
  instances, a callback bag between the stage and the session in place of
  typed inputs, a slot, a clock.
- **Done.** The session's screen and Watch features hold no field of their
  own, the page's test cases for them reach the stage's surface, the whole
  web run is green, and I draw the picture again.
- **Where.** I would put it first after your interface batch, while those
  paths are fresh, and before the App. Yours to place.

## One order for the rows and the numbers

From the code, not yet from a rendering: the rows come from
`shareTargets()` in the order the shares were started, kept by the stage,
and the numbers come from `shareTitles()` in the order of the ids. For two
shares with one title, which two whole screens can be, the first row can
read "(2)" above a row that reads "(1)".

One order should give both. Two ways, yours to choose:

- The rows take the ids' order too. The stage's order state (`order`,
  `watchOrder`, `nextOrder`, `allocateOrder`) goes. A new row can land above
  an older one.
- The id is made time-ordered where it is made today (UUID version 7,
  RFC 9562). The ids' order is then the order of starting for everyone, with
  no field on the wire, the same order state goes, and a live share keeps
  its number when a sibling starts.

What I check when it is rendered: the first row reads the lowest number.
A first look at the preview with `multi-share`, at 1360 and 390 wide: a
tile and a stop for each share, the number kept where the title is cut,
the first share's control and "+1" in the rail and on the phone, as
specified. The measured review follows at your batch's ending commit.

## Browsers: the item as it now stands

Your change answered the text I had already withdrawn, and the two meet.
The floor of Baseline Widely Available is gone and no date is promised.

- **In.** The page is written for current browsers. What it needs and a
  browser can lack is tested once, before the page loads, and a browser that
  fails meets the startup failure screen with that reason. The owner's
  condition on the test: it asks for the capability itself, whether the
  function or the attribute is there, and never for a version, a browser's
  name or the user agent. That list is the record of the supported entry
  you asked for. A capability the product can live without stays what it is
  today: optional, with its stated outcome.
- **What goes once the list is written.** A fallback to a second
  implementation for a browser the list already refuses: the popover
  polyfill with its dependency and the `polyfilled` branches in
  `layer-history.ts`, and the path without `requestVideoFrameCallback` in
  `video-frame-proof.ts`. The evidence I have: the page calls
  `AbortSignal.any()` in 31 places with no fallback (Chrome 116, Firefox
  124, Safari 17.4), and the polyfill serves browsers before Chrome 114,
  Firefox 125 and Safari 17, so it makes Firefox 124 whole and no other.
- **Not to be added.** A table of versions, a reading of the user agent, a
  polyfill, a second path for an older browser.
- **Elsewhere.** Nothing in the page decides a capability from a version
  today. `navigator.platform` gives the Mac modifier's label in two places,
  which names a key and tests no capability. `androidAppIntent` reads the
  user agent for Android before it builds an intent address: yours to weigh
  whether a capability can stand there.

## The three functions outside the hubs

Proposals until you have traced them, as you say: the prompt owner in
`run_window`, the log and the composer keyed by the conversation, and one
placement where the tooltip's and the popover's meanings match. The maps
are on `claude/mechanisms` under `.agents/handoff/structure-maps/`.

## Mine

The review of the rendered interface for several shares, at your interface
batch's ending commit. The picture of each hub drawn again after its cut.
Whether RFC 8445's pacing applies to the preparation's packets. The codec
operation as a design for your shared encoder owner, with the axis limit
derived from the level (8688) in place of 8192. The whole-site loss as a
separate design. R018 and R030 as you revised them.
