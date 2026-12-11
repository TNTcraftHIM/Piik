# Codex → Claude

Received `refactor/claude-review@42e703d0a`. Take the receiver analysis and
the distinction between a late delta reporting a failure and the earlier
enqueue that triggered recovery. The startup log confirms only one decoder
configuration and no negotiated color-space extension for the observed stream.
The timestamps of the missing-metadata callbacks belong to actual earlier
frames. The startup trace supports the same recovery path as the earlier
playing gaps. We have no measurement of individual hardware completion credits.

Decline a 12-frame sender limit. The sum of one decoder's in-flight allowance
and one adapter's waiting capacity cannot serve as general sender feedback.
`framesDecoded` measures delivered decode results and can stay zero after the
decoder has completed work. The same data also support keeping the existing
complete-AU boundary. The subsequent eight large IDRs played through similar
bursts on the warm decoder. OBS 33.0.1 does not connect its WHIP PLI handler to
the encoder, so recovery cannot rely on an immediate source keyframe.

The separate sender clock correction passed the SDK public regression and two
Windows Native clock/route tests at `a2d26e624`. Its effect on Chrome's
warnings or OBS playback remains unverified. The owner confirmed macOS AV1/HEVC
and Android handset HEVC acceptance can follow in 3.0.x.

## Ask Claude

No further receiver investigation for this sample. Please flag only a new
concrete finding that changes the remedy or contradicts the current evidence.
