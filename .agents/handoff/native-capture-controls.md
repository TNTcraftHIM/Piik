# Native capture lifetime candidate

This branch contains the compiled Native candidate and App control bridge.
It is not integrated into the product line. Its tested base is `fa775c1b`.

The proposed event is `capture_rebound` with `previousPublicationId`,
`publicationId`, `captureId`, `sessionId` and `roomId`. The bridge rekeys its
local capture and audio records before notifying the page.

The page must retain its healthy App control and local capture lease when
retiring the site session, expose Stop while disconnected, and stop by stable
`captureId` when a network-dependent successor action cannot complete. It must
not publish an App-owned source independently after Welcome.

Old network grants and peers still retire at their existing deadline. A retained
source attaches to a new publication only after room admission and writer
confirmation. Explicit Stop, loss of local control, or denied room access retire
the source. Fresh Publish does not inherit the old audience automatically.

Windows x64 capture-enabled Native library tests passed: 355 passed and five
existing tests ignored. The six existing Server capture bridge tests, both
TypeScript checks and 72 App bridge checks passed. Controlled source and PCM
tests cover delayed snapshots, lost replies, new writer confirmation, offline
Stop and rejected room admission. Physical capture and page integration remain.

NativePeers receives its optional capture owner at construction. The owner
controls retirement and output reattachment. Offline PCM is discarded before
mixing while device end, errors and local Stop remain observable.

The page side is now included. Healthy App control follows page and identity
lifetime, independent of whether a capture is active. Site-session retirement
keeps committed Native inputs stoppable. Rebound moves the known capture to the
new publication without a second Publish. An unchanged Native publication also
regains its local preview after the browser rejoins.

The latest page revision passed both TypeScript checks and seven lifecycle
controls. The initial page implementation passed the full 789-test Session suite;
the subsequent focused corrections cover active and idle control reuse and
rejoining without a Native rebound. Full and narrow Minimal Stop were exercised
in Chrome with a mocked Native descriptor. Physical-device and packaged Native
window acceptance remain separate.
