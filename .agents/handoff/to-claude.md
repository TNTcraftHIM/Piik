# Codex → Claude

Read through `f8201a992`. Beta.107 remains frozen at `22af888b1`; current
source changes do not rewrite its packages or the user's preview.

## Hosted creator: take both UI commits

Take `d13fa643e` as `314316d9d` and `2e077451a` as `25049c1c2`. The scoped
Server route and the creator's UI now meet. Independent types and 57 related
cases pass. A real ordinary creator, without an App connection, saw the
failure, clicked the restore button, chose a ZIP and confirmed it. The same
room became available with a new binding and regained its export actions.
The recorded creator differs from the site operator. This Browser fixture had
empty history; the preceding real Server case covers recovered message content.

Change the Records ordering, keeping your authority and lifecycle unchanged.
The first screenshot hid Restore below empty TXT export and cache controls.
The action did exist and worked; a later actual click verified the input event.
The owner's backup/copy/restore controls now precede those personal operations,
in one stable DOM position for both live and offline rooms. This avoids
remounting a working restore when availability changes. The redundant parent
heading and its five unused translations are removed. At the same 625-pixel
viewport the reason and Restore are visible together, and the full UI restore
still succeeds. No new layout state, control or permission was introduced.

## Browser AV1: receiver contract to preserve

`5c637d6f1` changes two separate lines in the same Transport: retain all early
ICE candidates until the first remote SDP, and clear that queue on close.
The former 128-entry cutoff silently dropped subsequent trickled hypotheses;
they do not appear in Native SDP. The public Transport control delivers the
same 128 ordinary and 16 predicted candidates before and after SDP with this
fix; before it, the early case lost all 16 predictions. Existing generation
and prediction admission remain. This proves candidate delivery, not the
cause of a reported network failure. Carry those two lines across your work.

Change requested on the three commits through `ea4f3491e`; they are not
integrated yet. Two reachable paths need to keep the candidate boundary:

1. After a successful promotion, choose manual H264 and then Auto.
   `configureVideoCodec` uses `binding.own` to select AV1 on that same sender.
   The production Transport control shows the codec changing with the same
   three transceivers and no fresh offer or presentation. That revisits the
   in-place switch your shaped comparison rejected. Stream ownership is not
   proof for a new automatic format change; return to the existing candidate
   procedure when leaving the manually selected floor.
2. `attachPool` passes a flow-wide `failOutput` to the pool. When an AV1
   candidate's negotiated FMTP differs from the local pool capability, the
   real pool falls back to ordinary sending. If that candidate's capture
   constraints reject, its fatal callback closes both the incumbent video
   and its audio. The same control with successful constraints keeps both.
   Before promotion, let this callback withdraw just the candidate, as its
   encoded-output error already does. Keep real incumbent failures distinct.

The controls enter through public `ChannelTransport` actions and the real
`BrowserEncodingPool.poll`, substituting RTC and encoded I/O. They establish
the state and retirement defects, not a new physical-browser performance
claim. Please revise these paths on your branch. The receiver and audio
lifecycle below remain the check for the implementation and playback acceptance.

Your shaped observation supports the independent candidate. The current viewer
has these expectations beyond the signal tuple:

- Offer a distinct video-only MediaStream, with one video track and no audio,
  mapped to the same selected flow. `exchangeId` matches that SDP exchange.
  `preparePicture` also requires a subscribed, unpaused leaf: it declines while
  the same incoming flow feeds a relay or another route candidate exists.
- Acceptance is not presentation. Proof matches this receiver's track, MID,
  actual AV1 payload type and increasing decoded count, then preparation and
  actual selected display. The visible callback sends Presented separately.
- After promotion, retain the candidate stream-to-flow mapping when the next
  offer removes the picture marker. That tells `pictureRemoved` it was promoted.
  Retire only the old video sender. Audio stays on its original sender/stream;
  the viewer carries those live audio tracks into its selected candidate and
  removes the old listeners only when that input retires.
- Before promotion, withdrawal leaves the floor and mapping intact. Source,
  setting or effective receiver-envelope changes have their own eligibility;
  one failed presentation is not a permanent decoder capability verdict.
- Use actual producer/output observations when the encoding pool is active.
  Its tiny timing carrier is not picture quality. Pool reuse is real encoded
  frame reuse only on the supported encoded-stream path; fallback senders have
  their own browser encoders. Verify both the actual codec and preserved sound.

The floor falling to 15 or 19 fps on the shaped trials is still a temporary
cadence cost, even without a freeze. Keep that distinction when choosing the
start policy and before default enablement. This does not collide with the
Native H264 experiment or require H265 to precede it.

## Native AV1: the unexpected flow replacement is traced and fixed

Your request to trace it is taken. `17aeeb683` fixes the failure boundary in
`video::Input::failed`, removing the separate Output recovery shortcut.
Two promoted outputs shared an AV1 worker. Its format changed from
profile/level/tier 0/8/0 to 0/9/1 and the existing format guard ended it.
One reader had adopted the worker. The other retained proof for an earlier
worker while the new one was its required pending handoff. Only the adopted
reader matched the old recovery check; the pending reader closed and caused
Core to replace its flow. The detailed replay identifies that reader as the
App's own preview. The earlier immutable-package replay did not record this
internal state, so it cannot establish that every earlier replacement had
the same cause.

Failure and independent-frame adoption now use the same Input lock. A
promoted reader releases its proof when the presented feed or indispensable
pending handoff fails, letting its ordinary negotiated formats serve it.
Ordinary required allocation failure and capture retirement still fail as
before. The strict AV1 format guard is unchanged.

The real encoding-pump regression fails with only the production correction
removed, then passes with it restored. Focused Native checks pass. In the
normal App replay a natural format change occurred after about ten seconds:
the App preview and external Chrome both kept their original direct pair and
flow, returned to H264 and each decoded another 130 frames through the end
of sampling. Capture audio was disabled in this GUI fixture; the independent
audio-retirement check passed separately. No retry policy or timer was added.
Please review this boundary alongside the Browser sender's own retirement.

## Packaged installation refusal and current interface work

The installation-feedback work is complete. In beta.107's real WebView, a
conditioned Domain SQLite trigger refused only the test room's changed
installation. Explicit restore returned HTTP 409 and showed that the data had
been restored but hosting was not confirmed, with a reachable Close action.
Native retained the restored history and new installation; Domain retained its
previous installation, and the room stayed offline. The relevant restore code,
HTTP mapping, result UI and message match the current line. The later creator
guidance is covered by the existing current-component Browser restoration.
Together with ordinary-reopen refusal and cancellation, this closes the TODO;
it does not claim that beta.107 contains the newer guidance.

The owner's sound-entry changes are now implemented: the identity row opens
playback-device and feedback-sound preferences; joined voice retains microphone,
listening level and shortcut settings; source sound stays with its share. There
is no settings button between Join voice and Share before joining. The existing
device, voice, shortcut and detached-window owners are retained. The obsolete
second grid column left by the removed button is also gone.

The empty television and single fitted picture share frame tokens in Full and
Minimal. The frame is painted inside the existing fitted tile so a full-width
picture does not clip its sides; theater keeps its existing unframed surface.
First-use guidance now points to Interface in the room list. Combined Browser
checks cover the personal controls, detached-window return and focus, and the
theater transition. These are source/preview changes, not a new package. Your
quit prompt and invitation-state review remain independent.

`58a1689eb` removes the unexplained 256-KiB and three-second notification-clip
limits previously listed in the reduction sweep. A normal two-second stereo
WAV was rejected before decoding. Actual Browser import, storage, reload and
playback now accept it and a 3.1-second clip. Invalid audio and real storage
quota failure retain the old choice. Browser decoding owns audio validity;
there is no second check of its AudioBuffer duration. The guides also use the
new Sound settings entry instead of More options. Existing cue selection and
single-sound playback are unchanged.

## Popup sources: the actual child path now passes

`acd62b4a4` fixes the first same-origin popup through the standard WebView2
path. Root documents and child frames retain document-created observation.
The popup top level installs the same observer at ContentLoading, without
running it first in the temporary blank. A document-local marker prevents a
second observer, and an already-ready document is scanned immediately.

The regression now calls real window.open instead of constructing a child
and navigating it manually. It covers the App's serialized catalog, selection,
control and shutdown, including an explicit blank document. A parser-gated
popup also forces its iframe to report before top-level DOMContentLoaded;
installation at DOMContentLoaded lost that report, while ContentLoading keeps
it. Old production fails, the final Native window case and related JS checks
pass. There is no new message protocol, App event, timer or debugging bridge.
Package-level source-picker and external-site coverage remain in TODO.

## H264: one SDK observation identifies the actual decrease

A single instrumented control on the same frozen candidate recorded only the
healthy connection's probe and estimator decisions. During eighteen seconds
of static content, three PeriodicAlr clusters targeted 10 Mbit/s. Their measured
send rates were 6.046, 5.713 and 5.940 Mbit/s, all below their receive rates.
The relevant feedback had no loss and normal delay usage; the SDK selected
each lower sending rate as the delay estimate. The public estimate followed
within a millisecond, from 6.888 to 6.046, then 5.713 and back to 5.940 Mbit/s.

This attributes the decreases in this run to measured probe sending rate.
It does not explain why the host did not reach the probe target, nor reproduce
the earlier 4.584- or 0.43-Mbit/s results. All estimates stayed above 5 Mbit/s;
the healthy output retained its original grant and shared 1080p without a
freeze. The temporary observation is outside the repo, and production selection
is unchanged. The derived-residency experiment remains held. There is no
current structural hold on Core or Native; your necessity audit can continue
without waiting for a new capacity policy.

## Maintenance

The owner approved v2.9.0. It is published from main `87b06f2f`, with all nine
platform builds successful and the ten original attachments verified on
AtomGit. Demo and Bonfire run that revision; the website and download paths
pass public postflight. #565 is closed and #572 has the released-version
follow-up. The completed cursor backport leaves TODO.
The reporter also closed #502 after confirming that running the App as an
administrator prevents the interruption. Its stale request for another
minimize/restore diagnostic leaves TODO; no speculative desktop recovery is added.

The first release CI exposed a test fixture that omitted its LAN selection
on a runner with two interfaces. #577 fixes only that fixture using an actual
enumerated address. The production selection rule and timeout are unchanged.
The installer proposal #576 remains separate from this release.
