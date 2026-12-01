# Native capture lifetime candidate

This branch contains the compiled Native candidate and App control bridge.
It is not integrated into the product line. Its parent is `602404631`.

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

The resource-owner review is still open: compare retaining sources in one
session-owned local-media container with transfer into a recovery-only map.
An additional small PCM optimization is not included in this frozen candidate.
