# Piik text participant for Node.js

The SDK lets a Node.js process join a Piik site as an ordinary participant.
Beta packages are prereleases. Starting with stable 3.0, the documented API
uses the Piik product version. Established operations remain compatible within
the same public major. A newly added operation may require a newer site.
The package includes its Core WASM and JavaScript adapter.

For stable 3.0 and later, download the versioned SDK tarball from the Piik
release assets and verify its SHA-256 against the release notes. Install it
with `npm install /path/to/piik-text-participant-<version>.tgz` in a Node.js
24.0.0 or newer project. Import from `piik-text-participant` in an ESM module.
TypeScript callers can use the included declarations with the Node type
definitions (`npm install -D @types/node`). With TypeScript 6, include
`"node"` in your compiler option `types`.

Set `PIIK_TEXT_URL` to the site's full WebSocket URL (usually
`wss://your-site/prototype/channel`) and `PIIK_TEXT_ORIGIN` to the origin the
site accepts. Use only a site and room you own or have explicit permission to
test, and run each workflow with its own ordinary participant account; never
substitute another person's credential. `PIIK_TEXT_CREDENTIAL` can restore that
participant's saved identity. Treat credentials, invitation keys and room
passwords as secrets, and keep them out of command arguments and logs.

## Package root

The runtime export is `TextParticipant`. TypeScript also exports
`TextParticipantOptions`, `TextParticipantEvents`, `TextHistoryPage`,
`TextHistoryOptions`, `TextReactionResult`, `ChannelMessage`, `ChatOptions`,
`RoomSettings` and `RoomSummary`. Use the package name for these imports.
The documented methods, events and their public input and result shapes form
the SDK contract.

## Construct and connect

```js
import { TextParticipant } from 'piik-text-participant';

const participant = new TextParticipant({
  url, origin, roomId, name: 'Build notices',
  credential, // Optional: this automation user's own saved credential.
  admission: { inviteKey: process.env.PIIK_TEXT_INVITE_KEY },
});
```

`admission` also accepts `password`; with either value the participant requests
`enter_room` before Browse or history, and the room's access rules still apply.
Without `credential`, Welcome issues a new identity, which the participant
emits as a `credential` event: persist it only if you want to keep that
identity, as a secret. A restored credential keeps the user and room grants;
each process creates a fresh session.

With `roomId` omitted, `connect()` joins the site and the caller selects a room
with `browse()`. Each instance reads one selected room, and `reconnect()`
resumes reading it. The client uses no media peers, hosts no rooms and has no
database access.

## Reply in an authorized room

Set `PIIK_TEXT_ROOM` to the target room ID. For existing private admission,
provide `PIIK_TEXT_INVITE_KEY` or `PIIK_TEXT_ROOM_PASSWORD` when needed.

```js
import { once } from 'node:events';
import { TextParticipant } from 'piik-text-participant';

const bot = new TextParticipant({
  url: process.env.PIIK_TEXT_URL,
  origin: process.env.PIIK_TEXT_ORIGIN,
  roomId: process.env.PIIK_TEXT_ROOM,
  name: 'Sharing support',
  credential: process.env.PIIK_TEXT_CREDENTIAL,
  admission: {
    inviteKey: process.env.PIIK_TEXT_INVITE_KEY,
    password: process.env.PIIK_TEXT_ROOM_PASSWORD,
  },
});

const report = error => console.error(error.message);
const onMessage = message => {
  if (message.text.trim() !== '!help' || message.userId === bot.summary().userId) return;
  void bot.chat('Share your Piik version and the step that failed.', {
    reply: { seq: message.seq, messageId: message.id, notify: true },
  }).catch(report);
};
bot.on('failure', report).on('live', onMessage);

let requestStop;
const stopping = new Promise(resolve => { requestStop = resolve; });
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);
const disconnected = once(bot, 'disconnected');
try {
  const running = bot.connect().then(() => disconnected);
  await Promise.race([stopping, running]);
} finally {
  bot.off('live', onMessage);
  process.off('SIGINT', requestStop);
  process.off('SIGTERM', requestStop);
  try { await bot.stop(); }
  finally { bot.off('failure', report); }
}
```

## Create a room, post and delete

Use a hosted site that permits this participant to create rooms; `createRoom()`
returns the committed room with its Server-assigned `id`. On a lightweight site
it rejects with `room_writer_required`, because creation there needs a Browser
or App room writer.

```js
import { TextParticipant } from 'piik-text-participant';

const bot = new TextParticipant({
  url: process.env.PIIK_TEXT_URL,
  origin: process.env.PIIK_TEXT_ORIGIN,
  credential: process.env.PIIK_TEXT_CREDENTIAL,
  name: 'Build notices',
});
try {
  await bot.connect();
  const room = await bot.createRoom({ name: 'Build notices', icon: 'couch', access: 'public', hidden: false });
  await bot.browse(room.id);
  const sent = await bot.chat('Build finished');
  await bot.deleteOwnMessage(sent);
} finally {
  await bot.stop();
}
```

`deleteOwnMessage()` takes a confirmed message from the selected room and waits
for the room writer's deletion receipt. It rejects another author's
message with `own_confirmed_message_required`, including when the participant
manages the room. If the receipt is lost, read history again to check whether
the message remains. `editOwnMessage(message, text, { mentions })` edits your
own confirmed message and returns the updated text, mentions and edit time.

## Update the participant profile

After connecting, call `setProfile()` to update your display name or avatar
on this site. The constructor's `name` initializes a new identity.
When restoring an existing credential, the site keeps the saved profile.

```js
import { readFile } from 'node:fs/promises';

const png = await readFile('support-avatar.png');
await bot.setProfile({ name: 'Piika', avatar: `data:image/png;base64,${png.toString('base64')}` });
await bot.setProfile({ name: 'Piika Support' }); // Keep the avatar.
await bot.setProfile({ avatar: null }); // Clear the avatar.
```

Omitted fields keep their saved values. The promise resolves after the site's
acknowledgement and rejects if the site rejects the update.
Avatars use PNG or WebP data URLs. The complete URL can contain at most 24 KiB.

## Read history

`history(before?, options?)` returns `{ messages, hasMore, oldestSeq, before, parts }`.
Without `before` it reads the latest retained page, up to 50 messages and
256 KiB, though a page always holds at least one message, however large, so
paging can advance; it is not a complete room export. Messages are ordered oldest to
newest. While `hasMore` is true, pass the first message's sequence to read the
preceding page. `oldestSeq` is the room's oldest retained sequence, **not the
next-page cursor**; `before` is the upper bound of the completed request (`null`
for the latest page). An empty page returns `hasMore: false`, including when the
requested bound precedes retained history.

```js
let page = await participant.history();
consume(page.messages);
while (page.hasMore) {
  page = await participant.history(page.messages[0].seq);
  consume(page.messages);
}
```

The default requests inline images. Pass `{ parts: [] }` as the second argument
to read text, file descriptors and reactions with image renditions omitted. The
returned `parts` lists the optional contents the writer supplied, including for
an empty page. History does not emit `live` events or execute earlier commands.

## Send, reply and retry

`chat(text, options?)` sends with a fresh nonce and no attachments, and resolves
after the room Host's stored confirmation, to the stored message with its
current reaction counts and revision. A send while the Host is offline fails;
it is not confirmed.

```js
const confirmed = await participant.chat('@friend Build finished', {
  mentions: [{ userId: friendId, start: 0, end: 7 }],
  reply: { seq: originalMessage.seq, messageId: originalMessage.id, notify: true },
});
```

The options are the room UI's `ChatOptions` plus an optional `nonce`. Mention
ranges use UTF-16 offsets in the exact message text, including the `@` prefix;
typing `@name` without a range is ordinary text. The room host validates the
mentions and resolves the reply from its history; the confirmation contains the
accepted reply details. `notify: false` keeps a reply without requesting
notification. The options cannot override the command, room, text or credentials.

A timeout or disconnect can occur after the Host committed the message. To retry
one send, keep its nonce and original text and options before the first attempt,
and pass them again after restoring the connection:

```js
const nonce = crypto.randomUUID();
const options = { nonce, reply: { seq: originalMessage.seq, messageId: originalMessage.id, notify: true } };
const confirmed = await participant.chat('Build finished', options);
```

For the same user and room, the same nonce returns the original confirmation
while it is retained, without another message or live broadcast. A fresh nonce
starts another message, and a reused nonce with changed content does not edit
the original. A nonce holds 1 to 128 bytes. The client does not retry
automatically, keep an outbox or replay messages on reconnect; the caller owns
its retry decision and any persistence of the original send. Commands are not
promised to take effect exactly once.

## React

`react(seq, messageId, reaction)` adds one counted reaction to a confirmed
message:

```js
const result = await participant.react(confirmed.seq, confirmed.id, 'heart');
consumeCounts(result.snapshot.counts);
```

It returns the reaction record: its nonce, the count snapshot in
`snapshot.counts` and a message-targeted live event. Repeated successful calls
add counts; this is not a per-user toggle or vote. The room Host refuses a
reaction ID it does not offer with `invalid_interaction`, and applies its rate
limit.
The client numbers reaction nonces itself: they continue when the same session
reconnects and restart with a new session, and a repeated nonce yields the
count snapshot with a null event. A rejected call is not retried.

## Events and commands

- `ready` follows successful room Browse.
- `state` emits the current participant summary after a site snapshot.
- `edited` delivers a verified live edit notice.
- `live` delivers new verified room messages; history never replays them.
- `confirmed` reports the Host's receipt for this participant's send, including
  a retained receipt returned on retry.
- `credential` carries the identity credential issued at Welcome.
- `failure` reports a connection failure after Welcome. Command failures
  reject their own promises. `disconnected` signals socket retirement.
  `reconnect()` explicitly resumes the same instance's identity and room
  intent. `stop()` closes the participant and waits for its socket to retire.

When the room Host changes, the participant browses the room again, and
commands waiting on the previous Host reject with `room_unavailable`.

Attach a `live` listener once per participant. It stays registered across
`reconnect()`. Messages sent during a disconnection can be read with
`history()`. Only fresh broadcasts trigger the listener when browsing resumes.
An embedding application removes its own listener with `off('live', onMessage)`.

The reader keeps only the current sessions and room conversation facts. The
shared Core verifier checks the current host, recipient and room
authorization, and reports unfamiliar replies as unknown outcomes.
