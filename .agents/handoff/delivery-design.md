# One engine for byte delivery

The owner's decision of 2026-12-01: file transfer and watch byte delivery
become one engine before the first public contract. This is its design, for
review before the code. The audit behind it is on `claude/mechanisms`
(`M4.md`, `A4.md`).

## The job

A reader obtains bytes of something a room member holds, through the room's
own connections: a file's ranges from a holder, or a video's ranges from the
sharer's App. Other members on the path pass the bytes on. Both jobs are
"read an extent of a keyed resource from the supplier the room planned".
They differ only in what the reader does with the bytes.

## Who owns what

| Fact | Owner |
| --- | --- |
| Who supplies whom, for each delivery | The room writer, through plans. Unchanged. |
| Extents in flight at one endpoint, with their consumers and their supplier | The engine |
| A download's position, its hash, its completion, what a failure means for it | The file reader, in the Core beside the engine |
| A viewer's read: its deadline, what a failure means for the player | The watch reader, in each runtime's adapter |
| Data lanes, local file and origin reads, writes to a sink | The adapter |

The engine has no clock. A read waits while its plan has no supplier, and
the reader that asked decides how long. That follows the rule already
accepted for the room writer: a request fails at its own owner's deadline.

## Keys and plans

A read names a key: `File { roomId, messageSeq, attachmentId }` or
`Watch { roomId, activityId, resourceId }`. A plan covers a scope: one file,
or one watch activity with every resource of its source.

The engine receives one plan shape, made from `FilePlan` and `WatchBytePlan`:
whether this session reads the origin, the upstream peer, the downstream
peers, whether this session's own reader may read, and the content:

- `Fixed { size }` for a file. Extents are known in advance, and the total
  of every reply is the plan's size.
- `Live { source }` for a page's media. A reply describes itself (media type,
  total size, end), and a plan with another source is another content.

Neither is remembered after delivery: the same read asked again is read
again.

## The wire

One request and one reply shape for both kinds. The envelope's `kind`
(`file` or `watch`) says which key the body carries.

- `pull { key, requestId, offset, length }`, length at most 64 KiB.
- `cancel { key, requestId }`.
- `error { key, requestId, code }`.
- An unknown operation is answered by its role, as today.
- A reply is one or more frames: a two-byte header length, a JSON header
  `{ requestId, offset, length, eof, mediaType?, totalSize? }`, then bytes.
  `length` is the whole reply's size, which may be zero, and `offset` is the
  frame's position. There is no prefix to tell kinds apart: a frame is found
  by its request.
- A sender keeps a frame within 16 KiB. RFC 8831 section 6.6 asks it of a
  sender while messages are not interleaved, so that one message cannot hold
  the association and the control lane with it. A receiver sets no size of
  its own: the transport bounds a message, and rule 5 bounds the bytes.

Codes on the wire: `unavailable`, `forbidden`, `busy`, `invalid_range`,
`invalid_response`, `source_failed`, `unsupported`, `unknown_outcome`. Each
reader turns a code into what its owner shows.

Against today: a file pull gains `length`, a file cancel loses `offset`, a
file frame's header loses the key, a watch frame loses the zero prefix, the
two families of codes become one, and a receiver no longer refuses a frame
above 8 KiB. That refusal would have been frozen with the contract. The
Native library accepts a message of 256 KiB, browsers as much or more, and
64 KiB is the default where nothing is advertised (RFC 8841).

## The rules, one each

1. **Admission.** A peer may read a key when the pair is granted the room and
   the scope's plan lists the peer downstream. The session's own reader may
   read when the plan says it receives.
2. **Aggregation.** Reads with the same key, offset and length share one
   range and one supplier request. A consumer is a party and a request, so
   one party may ask for the same extent twice.
3. **Supply.** A range without a supplier is given one when the plan has it:
   a local read when this session reads the origin, a pull to the upstream
   otherwise. Without a supplier, or before the plan arrives, it waits. An
   upstream whose lane closed supplies nothing until that lane opens again.
4. **Held pulls.** A pull from a peer of the room that the plan does not list
   yet is held until a plan lists it. This covers the plan reaching two
   endpoints at different moments. It ends without a clock: the peer cancels
   it, the peer's lane closes, or the pair loses the room. A pull from a peer
   with no pair is dropped.
5. **A reply is valid** when it is no longer than asked, short only at the
   end, and consistent with a total size when one is known. For fixed content
   the total is the plan's size.
6. **Delivery.** A complete reply goes to every consumer of the range, to the
   local reader as a result and to a peer as frames, and the range is gone.
   A reply that cannot be queued for a peer is answered to it with a code, so
   its read does not wait for the rest.
7. **A failed read ends that range only.** Each of its consumers gets the
   code. What a failure means beyond the read is the reader's business.
8. **A lost supplier does not end a read.** When the upstream's lane closes,
   or the plan names another upstream, the range drops what it had received
   and waits for supply again, with its consumers kept. A range that moves
   while the old lane stands is cancelled there. A lost consumer is removed,
   and a range nobody wants is cancelled upstream.
9. **The plan is the authority.** When a scope's plan is withdrawn, or its
   content becomes another source, the session's own reads of it end
   (`unavailable`). Peers are not told: each learns from its own plan in the
   same turn. For every peer that leaves a scope's downstream the engine
   tells the adapter to drop that peer's queued frames for the scope.
10. **One window, and a turn beyond the bound.** A reader keeps at most
    sixteen extents on request, 1 MiB. A data channel gives a reader no way
    to slow its sender, so what a reader asks for is what it may have to
    hold. A session keeps at most 320 requests out to one supplier, an
    upstream peer or its own origin: what one endpoint asks when it serves
    twenty receivers, the top of one person's forwarding count, each at a
    full window, 20 MiB of replies. A range beyond that waits its turn, in
    the order ranges opened, and holds no bytes. One peer may have at most
    320 requests open at a session, its held pulls among them. A peer that
    keeps the first half of this rule never has more, so `busy` answers only
    a peer that ignores its own bound, and no legal reader meets it. The
    session's own reader is never refused: its bound is its window.

## The two readers

**File.** In the Core. It keeps a window of aligned 64 KiB extents on
request from its write position, hashes each in file order, and hands it to
the sink, one write at a time. At the file's size it compares the hash. A
code ends the download and is reported as today: `busy` as busy, and an
interruption where a download that had written bytes would report the source
unavailable. A download whose file has no supplier keeps its reads in the
engine, where they wait.

Today's reader asks for one extent, waits for it, and asks for the next, so
a download moves at 64 KiB for each round trip whatever its path carries.
BitTorrent's specification (BEP 3) gives the rule for this shape of
protocol: "downloaders should keep several piece requests queued up at
once". The largest pull stays 64 KiB: with a window it bounds nobody's
speed, and it is what one range costs each endpoint that stores and
forwards it.

**Watch.** A read is a request for a result. The adapter gives each read the
response deadline the page already uses for media, and a read that outlives
it is cancelled. The deadline runs from the player's call, so it covers the
wait for a place in the window and the load of the runtime. A read that
timed out is passing: a route is being repaired somewhere on its path, and
a downstream cannot know where. The player's own load policy owns that
wait:

- hls.js retries a fragment's and a playlist's timeout in its controllers,
  so the loader reports one as a timeout. A manifest's it leaves to the
  loader, with the policy it hands over, and our loader honours that policy
  as the library's own loaders do.
- Shaka retries a plugin's rejection when it is a recoverable network
  error, so the plugin rejects that way.
- The MP4 pump is our own player. Its policy is the progressive one, a
  media element's on a stalled download: the window is asked again and the
  element waits, until the player ends or a code that is not the timeout
  arrives.

No queue and no retry loop of ours beside these. When a library's retries
are spent the person reads the reader's outcome, and the viewer moves to
its other route if it has one. A read that is cancelled by a seek sends
`cancel`. One player keeps one window of reads out, in place of four shared
reads, a fifth fetch refused, the page's 32 and the engine's 80.

## What changes for a person

- A route repair pauses a viewer's picture and resumes it: the read waits in
  the engine, and a repair that outlasts one read is ridden out by the
  player's own policy. Today the read fails at once, an HLS player does not
  retry it, and the viewer is left with an error.
- Nobody within the bounds of the product is told `busy`. A twenty-first
  download, or a viewer's read beside file transfers, waits its turn.
- Viewers behind one relay who ask for the same extent share one copy from
  the sharer. Each still has its own queue and its own cancel.
- A download through a relay whose data lane closes waits and resumes from
  its position.

## What goes

`file_delivery.rs` and `watch_delivery.rs` become `byte_delivery.rs`. The two
Native actors become one, and its queue drops frames by request for either
kind. The Browser's two adapters become one with two small users. The wasm
binding exposes one class. Gone with them: the second hold of early pulls,
the Browser's wait for a plan before a first read, the three stacked read
bounds, the second route for a lost link, and the adapters' own copies of
"is this peer still planned for this key".

## What was inherited and traced

The first draft carried four numbers over from the two engines. None had a
recorded reason, and each was asked what forces it.

| Inherited | Traced | Now |
| --- | --- | --- |
| One extent on request for a file, four reads for a viewer | Nothing forces it. It sets speed at extents times 64 KiB for each round trip. | A window of sixteen, by BEP 3's rule |
| A frame of 8 KiB, refused above it | The transport accepts 64 KiB by default and 256 KiB in practice. RFC 8831 advises a sender 16 KiB. | 16 KiB for a sender, nothing of our own for a receiver |
| A held pull answered `route_timeout` after five seconds | Every held pull ends by its plan, its cancel or its lane. The clock ended a download that rule 8 says waits. | No clock in the engine |
| One remembered range for fixed content | Never measured. With a window, readers in step share ranges in flight by rule 2. | Removed |
| A read beyond the bound answered `busy` | The bound's reason is bytes in flight, and a range that waits holds none. A refusal makes every reader repair it: a download ended, a player gave up. BEP 3 gives the other form: requests that cannot be served at once are "queued up in memory". | A turn, in the order ranges opened |

## Open points for the review

- The window is a fixed sixteen. BitTorrent clients moved from a fixed queue
  to one that follows the measured rate. Ours is fixed because it costs
  1 MiB and leaves a ceiling of 1 MiB for each round trip. A path measured
  against that ceiling is the reason to make it follow the rate.
- The MP4 pump waits for as long as its player lives, where hls.js and
  Shaka give up after their retries and the viewer moves to another route.
  A viewer on a file whose room route never returns stays waiting until the
  activity ends or the viewer leaves.
- A lane that reopens without a new room snapshot resumes waiting reads
  through `peer_ready`. The engine and both adapters are tested with the
  signal. That a real transport reopens the lane and gives it is not shown
  here.
