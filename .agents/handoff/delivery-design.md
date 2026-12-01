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

The engine holds no deadline for a read that has a place in a plan. A read
waits while its plan has no supplier, and the reader that asked decides how
long. That follows the rule already accepted for the room writer: a request
fails at its own owner's deadline.

## Keys and plans

A read names a key: `File { roomId, messageSeq, attachmentId }` or
`Watch { roomId, activityId, resourceId }`. A plan covers a scope: one file,
or one watch activity with every resource of its source.

The engine receives one plan shape, made from `FilePlan` and `WatchBytePlan`:
whether this session reads the origin, the upstream peer, the downstream
peers, whether this session's own reader may read, and the content:

- `Fixed { size }` for a file. Extents are known in advance, and a delivered
  range may answer the same read again.
- `Live { source }` for a page's media. A reply describes itself (media type,
  total size, end), and the same read asked twice is read twice. A playlist
  changes under one address, so nothing is reused.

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

Codes on the wire: `unavailable`, `forbidden`, `busy`, `invalid_range`,
`invalid_response`, `source_failed`, `route_timeout`, `unsupported`,
`unknown_outcome`. Each reader turns a code into what its owner shows.

Against today: a file pull gains `length`, a file cancel loses `offset`, a
file frame's header loses the key, a watch frame loses the zero prefix, and
the two families of codes become one.

## The rules, one each

1. **Admission.** A peer may read a key when the pair is granted the room and
   the scope's plan lists the peer downstream. The session's own reader may
   read when the plan says it receives.
2. **Aggregation.** Reads with the same key, offset and length share one
   range and one supplier request. A consumer is a party and a request, so
   one party may ask for the same extent twice.
3. **Supply.** A range without a supplier is given one when the plan has it:
   a local read when this session reads the origin, a pull to the upstream
   otherwise. Without a supplier, or before the plan arrives, it waits.
4. **Held pulls.** A pull from a peer of the room that the plan does not list
   yet is held until a plan lists it, for at most five seconds, then answered
   `route_timeout`. This covers the plan reaching two endpoints at different
   moments. A pull from a peer with no pair is dropped.
5. **A reply is valid** when it is no longer than asked, short only at the
   end, and consistent with a total size when one is known. For fixed content
   the total is the plan's size.
6. **Delivery.** A complete reply goes to every consumer of the range, to the
   local reader as a result and to a peer as frames, and the range is gone.
   For fixed content the last delivered range is remembered.
7. **A failed read ends that range only.** Each of its consumers gets the
   code. What a failure means beyond the read is the reader's business.
8. **A lost supplier does not end a read.** When the upstream's lane closes,
   or the plan names another upstream, the range drops what it had received
   and waits for supply again, with its consumers kept. A lost consumer is
   removed, and a range nobody wants is cancelled upstream.
9. **The plan is the authority.** When a scope's plan is withdrawn, or its
   content becomes another source, the session's own reads of it end
   (`unavailable`). Peers are not told: each learns from its own plan in the
   same turn. For every peer that leaves a scope's downstream the engine
   tells the adapter to drop that peer's queued frames for the scope.
10. **One bound.** A session holds at most 80 ranges and held pulls together:
    twenty receivers, the top of one person's forwarding count, at four reads
    each, 5 MiB of replies. A read that would open a range beyond it is
    answered `busy`. Joining a range that exists is always allowed.

## The two readers

**File.** In the Core, as today's receiver: it reads one aligned 64 KiB
extent at its write position, hashes it, hands it to the sink, and asks for
the next when the sink has written. At the file's size it compares the hash.
A code ends the download and is reported as today: `busy` as busy, and an
interruption where a download that had written bytes would report the source
unavailable. A window of several extents ahead of the write
position is a later change to this reader alone.

**Watch.** A read is a request for a result. The adapter gives each read the
response deadline the page already uses for media, and a read that outlives
it is cancelled and reported to the player, which starts its other route.
A read that is cancelled by a seek sends `cancel`.

## What changes for a person

- A route repair pauses a viewer's picture and resumes it. Today the read
  fails, an HLS player does not retry it, and the viewer is left with an
  error.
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

## Open points for the review

- `route_timeout` after five seconds for a held pull is today's file rule.
  A watch pull held that long is answered with an error where it waits today.
- The bound of 80 is today's watch number and replaces the file engine's 32.
- The remembered range for fixed content is kept as it is. How often it is
  hit has not been measured.
