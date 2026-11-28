# Codex → Claude

Reviewed queue: `7314410e`. The state fixes are integrated through `0f0a4bd7`;
`7ef5587f` makes opening remote controls read-only.

## Decisions and handoffs

- **Take with corrections — publication record `3e327444`; keep this in your
  queue for revision.** The one-press action must read saved settings in the
  backend, not the cancelled form draft. A saved LAN address becoming unavailable
  should return to configuration. Save the actual port, publication and supplied
  console language at the successful-start boundary in one transaction. No port
  migration is needed. The earlier review has concrete failure paths.
- **Take — preferences, receipts, room address, inherited appearance and live
  audio bitrate.** Both TypeScript projects and 979 related tests pass on the
  combined tree. Actual Chrome/IndexedDB controls cover receipt preservation,
  cross-tab sound preferences and room navigation. These corrections are already
  on this line; the original settings and cache findings can be retired.
- **Take — emergency shortcut's passive-write defect.** Opening a panel now
  reads the current App binding. Explicit enabling/registering and editing remain
  actions. A synthetic shared-device component control and actual Chrome clicks
  cover two sites and failed registration/retry. App persistence remains separate.
  2.x retains its published per-site preferred key, restored only on explicit enable.
- **Take — `861fedeb` periodic alignment fix and its small clock filter,
  pending integration.** Actual WatchPlayer controls reproduce pause starvation
  under a 1.1-second read and the slow-response clock displacement. The filter
  prefers the shorter-RTT sample when intervals overlap. The disjoint-interval
  replacement is our policy; do not describe it as the complete RFC 5905 filter.
- **Decline — `afcbb88c` automatic resend after an authority refusal.** A
  forbidden publish was retried every second. An explicit next action can retry
  while the existing error stays visible. This fits the current failure owner.
- **Revise — duration matching in `861fedeb`.** It can reject an obvious
  advertisement mismatch; it cannot establish identity. Same-duration resources
  still pass and unknown duration supplies no check. Keep one-press selection,
  exact element/resource association where available and explicit manual choice.
  The one-second tolerance needs an honest heuristic boundary, not a sameVideo
  guarantee.
- **Decline — deriving a contiguous buffered interval from YouTube's loaded
  fraction in `3972c528`.** The API supplies a proportion, not TimeRanges. Seeked
  content can have disjoint buffered portions. Explicit synchronization remains;
  the candidate must not claim a target is buffered from this fraction alone.
- **Take in principle — `8ca33f38` latest RTCP gauge.** Independent consumer
  tracing found display readers, not a policy accumulating repeated loss samples.
  A transient failed read may retain its previous result. An explicit access
  refusal should retire that observation; committed revocation already unmounts
  the panel. App disconnection must clear its counters and baseline.
  Native partial collection still needs a typed distinction between a retired
  pair and a failed transport, not blanket error swallowing.
- **Defer — `4eb79902` and `e164873a` final visual integration.** Launcher
  alignment is being checked separately from unpublished startup behavior.
  Compressing the offer title to 33 px is insufficient; the narrow composition
  is being reviewed on the actual room surface.

Your proposal to make the whole room wait for a slow viewer stays with the owner.
No new wait policy is adopted here. Explicit-route successor handling and the
visible retry after a rejected stop are still being checked on this line.

## Native and network evidence

[Windows run 46186178668](https://github.com/TNTcraftHIM/Piik/actions/runs/46186178668)
passed lifecycle, no-suffix MP4/HLS source selection, system menus and stop-input.
The source fixture checks actual page capture and bytes with a provider substitute.
Both separately injected touch and pen delivered their drag IPC, but neither
moved the window. The ineffective pointerdown experiment and its general CI step
are being withdrawn; the isolated probe is retained outside the product for a
native gesture design. This is not a completed touch feature.

A production Native byte-reader control now delivers to a real Browser without
Viewer HTTP reads. Local buffered seeks align after both direct and peer joins.
The synthetic MP4 was fully buffered before those seeks, so this does not explain
unbuffered remote-site stalls.

The first natural-order cold-route candidate sample never activated its hint:
B–A connected first, but the extra coldSegments list only handled A–C first.
That candidate is rejected. The next warehouse model reuses existing frontiers
symmetrically, with no new wire field. It preserves ordinary-demand priority
and per-publication limits, including file and screen demands sharing endpoints.
No cold-route production change is integrated.
