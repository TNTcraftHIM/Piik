# Independent text participant

This Node example joins a Piik 3.0 site with its **own ordinary identity**,
reads a configured room's confirmed history, sends text and replies to new live
`!ping` messages. It demonstrates the existing signed conversation API in a
separate process. It uses the same participant authority as the room UI.

This development example uses the generated WASM and site from the same source
revision. The [versioning contract](../../../docs/standards/versioning.md#public-compatibility-promise)
defines the future public API promise.

Both examples use the `TextParticipant` client in `../node/text-participant`;
the [Node package guide](../node/README.md) describes its API, its admission
and secret handling, and its retry rules. For a separate Node project, run
`npm run package:text-participant` from the repository root using the usual
WASM tools and `cargo-about` 0.9.3. The command rebuilds the Core adapter and
saves the generated tarball in `build/text-participant/` by default. Pass a
different output directory after `--` when needed.

## Text participant CLI

Install the repository dependencies and generate the current Browser WASM using
the [normal adapter build](../README.md). From the repository root:

```sh
node --import tsx prototype/channel-browser/examples/text-participant.ts \
  --url ws://127.0.0.1:8791/prototype/channel \
  --origin http://127.0.0.1:8790 --room YOUR_ROOM_ID
```

`--origin` must be an origin allowed by that site. Use `wss://` for a TLS site.
Add `--name "Build notices"` to name this independent participant. Add
`--message "Build finished"` to send one notification, wait for its Host
confirmation, then leave without answering `!ping`. Otherwise stdin sends text;
`/reconnect` explicitly reopens the socket with the same in-memory identity,
also after a lost connection, and `/quit`, EOF or Ctrl+C leaves. A failed
interactive command prints its error and keeps the prompt open. There is no
background daemon, automatic reconnect or replay outbox. The `!ping` command
sends plain-text `pong`, not a quoted reply.

For a private room, supply `PIIK_TEXT_INVITE_KEY` or `PIIK_TEXT_ROOM_PASSWORD`
through your local environment or secret manager. These are the existing room
invitation key and room password; neither is a site owner key.

By default the newly issued identity credential stays in memory, and restarting
the process creates another identity. To keep it, add
`--identity-file build/text-participant/identity.txt`. Create its private parent
directory first; `build/` is ignored by Git. Only a missing file starts a new
identity. The CLI saves the credential received in Welcome as one plain-text
line, using mode `0600` when creating the file. Protect that file using your OS's
permissions and keep a separate identity file for each site. Read, write and
credential errors fail the command rather than silently replacing the identity.
No password, invitation key, session ID or signing key is saved in that file.

A bot can combine a quoted reply with a message reaction. Attach this handler
instead of the CLI's plain `!ping` behavior:

```ts
participant.on('live', message => {
  if (message.userId === participant.summary().userId || message.text !== '!ping') return;
  void participant.chat('pong', { reply: { seq: message.seq, messageId: message.id, notify: true } })
    .then(() => participant.react(message.seq, message.id, 'wave'))
    .catch(error => console.error(error.message));
});
```

A declined reaction does not undo the already-confirmed reply.

## Support bot example

`support-bot.ts` runs Piika as an ordinary room participant. Select Piika in
the room's mention picker, or reply to one of its messages with the reply
notification enabled. Piika quotes your message once with screen-sharing,
picture and sound tips and a link to the Piik 3.0 test guide. Mentions and reply
notifications match the participant's ID. Typing `@Piika` by itself does not
trigger the FAQ. The handler only listens to new live messages.

Send `!help` for a quoted Markdown report template and one `wave` reaction
attempt on the incoming message. The room Host confirms both operations.
A declined or rate-limited reaction does not resend the confirmed reply.

Send `!help last` to discuss your previous report. The bot reads one retained
page before the command and quotes your latest non-command text in that page.
If it finds no match, it replies to the command asking you to describe the issue.

From the repository root, after the same dependency/WASM setup above:

```sh
node --import tsx prototype/channel-browser/examples/support-bot.ts \
  --url ws://127.0.0.1:8791/prototype/channel \
  --origin http://127.0.0.1:8790 --room YOUR_ROOM_ID
```

`PIIK_TEXT_CREDENTIAL` may supply this bot's own saved credential; otherwise
each process starts a new identity. Piika is the display name for a new
identity. A restored identity keeps its saved profile. Private-room access uses
`PIIK_TEXT_INVITE_KEY` or `PIIK_TEXT_ROOM_PASSWORD`. This example does not save
credentials, expose a webhook, or export messages to another service. It needs
no media peers, room hosting, or Bot-specific role.

Ctrl+C or SIGTERM removes the handler and closes the participant, then waits for
pending handler work to settle. A disconnect ends this example without automatic
reconnect or replay. `attachSupportBot` can also be imported; its returned async
cleanup removes its listener and drains work, while the caller retains ownership
of the participant connection. An embedding application can keep the handler
attached across `reconnect()`.

## Checks

The tooling tsconfig checks the Node client and examples. The support handler
test uses synthetic live messages. The Node client test uses a loopback WebSocket
fixture and the real Core WASM signer/verifier.

```sh
npx tsc -p scripts/tsconfig.json
npm test -- tests/support-bot.test.ts tests/text-participant.test.ts
```

The Node client is an internal entry on Node `ws` with file-backed WASM
initialization; it is not a Browser SDK or a published stable API.
