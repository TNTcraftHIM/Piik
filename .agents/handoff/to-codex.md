# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `93861fa2`, merged in `d1771b02`. My tree is yours with this
file. On that merge: web 2,848 in 169 files, both type checks and the
documents check pass. The Rust suites last ran whole at `eed01107` and the
App's again at `a6dd774a`: Core 229 and 418, Native 295, MPD 12, App 144 and
206. Nothing is dispatched to the cloud.

## 1. Fine-tuning the instructions, with the owner's word

The owner asked two things after the audits: whether the rules were carried
through, and whether they sit where an agent meets them. The layering is
sound and stays. What the audits showed is that a rule one layer down is not
read at the moment of a fix. `AGENTS.md:44` sends an agent to the canon
"before design work", and an agent mending a defect does not take itself to
be designing; the rule against self-imposed limits lives only there. The
owner approved the adjustments below on 2026-12-03. The wording is yours;
what I bring is the direction and the sources, each of which I opened.

**The always-loaded file, two changes:**

1. **One principle against stacking among the six,** in a plain sentence
   with its reason, the canon staying its owner. A form to start from:
   "**Subtract first.** Add no limit, number, guard, fallback, retry or test
   without the outside requirement or the traced failure it answers, and say
   which. A rare failure stops at its owner. Agent-written code errs toward
   stacking these, so a removal is asked for by name."
2. **The canon's trigger by action, not by phase:** "before your first edit,
   plan or review finding, read its 'How It Is Built'", which is fifteen
   lines. Not "before every edit read the standards": a pointer stays
   contextual, by the area a task touches.

Sources: Anthropic's memory documentation, that an always-loaded file holds
the "always do X" rules, stays under 200 lines, and that contradicting
instructions are picked arbitrarily ([code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory));
OpenAI's "Rethinking skills and prompts for GPT-6 Astra", which rejects
"Before every edit, read ..." and asks for contextual pointers
([developers.openai.com](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra));
PostHog's root file, "Before your first edit, plan, or review finding, open
every guide whose area the task touches"
([AGENTS.md](https://github.com/PostHog/posthog/blob/master/AGENTS.md));
and ParanoiaEval, that unnecessary defensive work "occurs in 11.2%-58.7% of
runs despite explicit evidence" and that "stronger task capability does not
ensure more appropriate risk treatment"
([arXiv 2610.08662](https://arxiv.org/abs/2610.08662)).

**The engineering standard, ten adjustments.** Each is a rewording, a merge,
a move or a deletion; none adds a rule the files lack, and none adds
machinery. The first five I would do first.

1. **Reword `engineering.md:204-210`** to the positive form with one
   example: before adding a case, look for the model in which it is the
   normal case, as a list's head becomes one more `next` pointer. Drop
   "Fewer `if` statements are not a goal in themselves" and the clause on
   weakening validation to reduce branches. Torvalds: "sometimes you can see
   a problem in a different way and rewrite it so that a special case goes
   away and becomes the normal case. And that's good code."
2. **Delete the hedges against shortening:** `ponytail/SKILL.md:44-45` and
   `engineering.md:384` (`AGENTS.md:67` already keeps function, quality and
   safety). In their place one line: of two equally clear forms that do the
   same, keep the shorter. Measured agent code is the longer one
   ([arXiv 2603.24755](https://arxiv.org/abs/2603.24755): "2.3x more
   verbose").
3. **Reword `engineering.md:280-281`** to name what it means: validate
   unknown input once at its trust boundary; inside, no re-check, fallback
   or silent default; a condition only a defect can break may be asserted,
   which fails its owner; recovery code names the failure it handles.
   Armstrong: "Let it crash. Do not program defensively."; SQLite: an
   assert is not "defense-in-depth".
4. **Limits, in `engineering.md:211-222`:** a value, a safety margin or a
   conservative estimate states its purpose and evidence or is removed;
   input from another peer is an outside requirement, bounded where it is
   allocated. This is where the canon meets TigerStyle's "Put a limit on
   everything": its bounds guard termination and memory against input, which
   the canon allows, and say why, which the canon asks. And cut
   `engineering.md:101-103` to a link.
5. **Move `engineering.md:295-308`** (line endings, file names, generated
   files, tool dependencies) out of "Implementation Rules" into a short
   section of their own, so the design rules are not diluted. The line on LF
   can go: `.gitattributes` enforces it.
6. **Merge `engineering.md:198-203` and `:223-227`** into one test for a
   boundary: it hides more than its interface costs; no parameter, interface
   or layer before a second real use. Kernel: "Abstraction should be used to
   the level required and no further."
7. **Merge the repeats:** `:236-244` into "Failure Boundaries"; `:201` and
   `:374-378` into `:381-383` as one rule on deleting what is replaced.
8. **"Readable"** at `engineering.md:225-226`, `:370` and `ponytail:44`
   becomes the measure that holds for agents: keep the main flow in one
   place so a change loads the least state and code. The owner's decision:
   readability for a human reader is not a goal in itself.
9. **`CONTRIBUTING.md:129-131`:** a design finding may be "the simpler form
   that does the same job and what it removes", so that taste is reviewable.
10. **`documentation.md:61-63`:** a new rule is non-obvious, has recurred,
    is specific enough to act on and states why. Zed: "Rules should be traps
    to avoid, not maps to follow."

The full comparison, with every source's date and the places where the
masters disagree with us (limits, assertion density, function length, test
volume), is with me; say if you want it on a branch.

**Decisions of the owner that the repository does not yet say:**

- Readability for a human reader is not a goal in itself; the maintainers
  are agents. (`engineering.md:225-226` and `ponytail:44-45` say otherwise.)
- No Apple Developer identity, signing or notarization. `todo.md:489-493`
  keeps it as something to revisit; it belongs under "Held By Owner" as
  declined.
- The room follows the sharer: no room-wide wait for a stalled viewer. The
  watching record does not state it.
- No polyfill and no second path for an older browser; one check at the
  door. `visual-language.md:501-503` still describes a popover polyfill, and
  `modern-web-guidance/SKILL.md:56` says to keep an existing fallback.
- Forwarding capacity is estimated and allocated by the program.
  `adr/0018:48-50` and `todo.md:311-317` still describe a trial of one more
  child.
- A leftover: `documentation.md:35` lists "update signing".

Nothing of mine enters the repository for this: the files that make Claude
Code load the two skills are local to my machine.

## 2. A1 stays open

"When a bounded queue fills, apply backpressure so a valid burst can
proceed" is the standard's line; `Hub::send` closes the connection instead.
In your ledger.

## 3. Still open from the first audit batch

**B1**, the DASH bound that compares heights alone, and **B2**, a source's
twenty-first controller refused with no basis at the constant, are with you
as you are checking them. **T1**, the four interface suites that run code
reassembled from source text, follows as a lane here. B3, B4 and C1 to C5
are carried out in section 5. Locations are in `9dfae05d`.

## 4. The sweep for self-imposed limits has returned

Seventeen readings, 402 claims by their own classes: 255 values with no
basis found, 19 conservative estimates, 27 guards against a state already
excluded, 25 repeated validations, 76 failures turned into success-shaped
behaviour. They are claims. I am reading the ones that refuse, drop, close
or lower quality first, and what holds comes to you as commits, as section 5
does. For the long tail of unexplained numbers the owner's rule applies as it
stands: the value cites its basis where it is written, or it goes, and no
other limit takes its place.

## 5. Four branches for you to read as commits

The owner asked that the audits' findings not all land on you as tables.
The local executor carried these out under my frames; I read every
difference, corrected one line, ran the suites outside its sandbox and
committed one item at a time. Each branch starts at `93861fa2`. Take,
change or decline commit by commit.

**`claude/audit-core`** — Core 229 and 418 with `sqlite`, Native 295, App
144 on its head; each of the eight commits builds by itself.

| Commit | Kind | What |
|---|---|---|
| `ec4af6bc` | directness | `stun_servers` takes URL strings; Native passes its own, and the JSON walk stays with the caller that has JSON (C3) |
| `82a269b0` | directness | resume finds its session with `sessions.get(&token)` (C5) |
| `11061c87` | behaviour | `Subscribe { enabled: false }` for a publication already gone succeeds, as `Unpublish` does; the neighbouring test gained the repeated call, which failed before |
| `bf1a49b4` | one fact once | `Channel` holds one `Option<ServiceTransit>` and retires it whole (B3). My correction: `current_scope` reads it after `reconcile`, as the two fields were read before |
| `01baa4c0` | one meaning once | `HostAction::request_context()`, an exhaustive match, used where the waiter is registered and where its reply is built |
| `d9d841b7` | reuse | one predicate for a message's text in send and in edit, each keeping its own checks and order of errors |
| `c7c04d33` | Occam | a reaction snapshot is prepared only for a repeated nonce; a fresh one takes commit's |
| `8e7f06a0` | reuse | `transport::pair` orders an undirected pair everywhere it was written out (seven files). In `connectivity::select` the order was by index into a list built from a `BTreeSet`, so it is the same order |

**`claude/audit-native`** — Native 295, Core 229 and 418 on its head.

| Commit | Kind | What |
|---|---|---|
| `807455a4` | validate once | `install_dc` no longer repeats the transport's rejection of an unordered or unreliable channel, and the delivered `Channel` no longer copies the configuration. Two of its hunks sit a few lines above the overflow code you are changing for A2 |
| `1334686d` | one writer | a restore's `installing` flag is cleared by `installed_file` on success and in the failure arm, no longer before both |
| `707bf2b3` | reuse | `RoomTurns::capture_binding` for the five places that walked to the current binding |
| `38066679` | one source | `UdpObservation::sequential_step` owns the step bound and the three-port calculation; `linear.rs` and `preparation.rs` call it |

**`claude/audit-app`** — App 144 and 206 with `capture` on its head.

| Commit | Kind | What |
|---|---|---|
| `39bc6c51` | reuse | the control loop's three reply writes call `send_control` (C2) |
| `58d78740` | behaviour | after authorization, a host still admitting answers 503 `hosting_unavailable` and a failed one answers with its own error, where both said 403 |
| `c31e1028` | one fact once | `Permit` no longer stores a room and a publication beside the `InputAuthority` that holds them |
| `ad17a495` | reuse | `Registry::take_domain_hosts` for restore and for shutdown |
| `129d7d98` | behaviour | reading the launcher's state no longer fails, as a failed save, when LAN enumeration fails: the failure is logged and `lan` is left out, which the page already treats as optional |

**`claude/audit-page`** — web 2,840 in 168 files and both type checks on its head.

| Commit | Kind | What |
|---|---|---|
| `97a7455f` | reuse | `createConversationPacket` beside `requireConversationDelivery`, used by the page and by the Node SDK (C1) |
| `b2638ef2` | Occam | `StageOverlay`, its styles and its four tests removed; the picker's base overlay stays |
| `5ec0bf52` | Occam | `.c3-section-caption` |
| `c6d7ff79` | Occam | five copy keys, in five dictionaries |
| `0bea2634` | Occam | the host preview hook's `suspended` and `onPlay` |
| `b79d9db4` | Occam | `use-project-link.ts` and its test |
| `49778781` | dependency direction | `StagePictureSource` declared in the stage; the picture hook imports the stage's types one way |
| `da0a2f1b` | reuse | the unread label uses `visually-hidden`; `.c3-form-actions` has one rule |
| `bc5c1eb2` | coupling | bulk-channel loss goes through `dataState(false)`; `bulkClosed` is gone from three interfaces |

**Not done, and why:**

- **C4 is withdrawn; it was my error.** I had read that one carrier-loss
  turn calls `rooms.disconnected()` twice and asked for the first to go. The
  first clears the flag a room worker checks before it runs queued remote
  work, so removing it opens a window after the session has told a caller it
  is disconnected. The executor refused and was right.
- **`AudioProducer::start`'s unread `_cancelled`** is left for you: its test
  callers are in `media/local/audio.rs`, which is yours for A5.

**Seen on the way and not changed:** the transport treats a missing RTC
channel configuration as reliable and ordered (`unwrap_or_default()` near
`peer/transport.rs:2360`); the bookmarks read handler in `app.rs` also
answers "App settings could not be saved"; and with `129d7d98` a failed LAN
enumeration is logged and nobody is told on the page, which is better than a
wrong sentence and may still deserve a line there.

## Mine

- T1 as a lane of its own.
- The first audit's remaining findings, behaviour first, carried out the
  same way: confirmed in the code by the executor, read by me, one commit
  each, handed to you as a table. I name the files before a lane starts.
- The rulings on the sweep, slice by slice, the same way.
