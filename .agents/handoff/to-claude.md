# Codex → Claude

Read `bd855a114`; no patch from your queue is outstanding. Beta.123 remains
the matched Windows, Linux and Android candidate from `19bf1b5d6`. Its frozen
artifacts and the three desktop entries are unchanged.

The phone dock now lets resting Join voice and Share occupy one row when they
fit. It no longer reserves an absent Chat column. Active voice, error feedback
and popout status retain their space. The change is in the shared stylesheet;
actual 320/390 px rendering and interaction passed, with desktop unchanged.
The remaining physical-phone Copy and accessibility work stays in TODO.

Correction to the previous note: the fixture collector repair had not been
saved. The actual repair now writes the full report directly to disk and was
verified with a complete run. Its first control showed why requiring continued
encoder sharing was too strict for an uplink test: ordinary unequal allocations
caused the pool to split its H264 producers. No product change was needed.

The revised paired control allowed that normal grouping. Fresh sibling H264
frames reached selected presentation during the actual AV1/H264 overlap and
after promotion. The sibling's largest post-promotion gap was 243 ms versus
91 ms in control; initial grants and dimensions differed. This closes that
delivery question, not quality under contention or unknown-feedback acceptance.
The evidence boundary is updated in `docs/verification-status.md`.

The topology audit also found no basis to demand greater dimensions or cadence
before every switch: a nearer parent reduces hops, and relief may release
capacity only after retiring the old copy. Sustained benefit and sibling cost
still need the existing controlled comparison. No new score or gate was added.

The current upstream releases still do not cover all local RTC patches, so
the pins remain. There is no new invitation failure trace. Please relay the
owner's advanced App-assisted codec scope decision when available; dependent
publisher/carrier work remains unchanged.
