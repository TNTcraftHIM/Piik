import { transitPolicy } from "./fixtures/room-host-input";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import { snapshotSchema, type ChannelMessage, type StoredMessage } from '../src/client/channel/protocol';
import type {
  ProfileUpdate as SdkProfileUpdate,
  StoredMessage as SdkStoredMessage,
  TextMessageEdit as SdkTextMessageEdit,
} from '../crates/browser/node/index';

test('Node text conversation ignores unrelated media descriptions and retains delivery checks', async () => {
  const rust = await import('../crates/browser/pkg/piik_browser.js');
  await rust.default({ module_or_path: await readFile('crates/browser/pkg/piik_browser_bg.wasm') });
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  const [host, local, user, owner, binding] = Array.from({ length: 5 }, () => randomUUID());
  const message = { id: randomUUID(), seq: 1, userId: user, text: 'fixture', time: 1, attachments: [] };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const client = new TextParticipant({ url: `ws://127.0.0.1:${address.port}/channel`,
    origin: 'http://127.0.0.1', roomId: 'room', name: 'Text fixture' });
  const commands: string[] = [], live: ChannelMessage[] = [], errors: unknown[] = [];
  const storedMessage = { ...message, reactions: { revision: 0, counts: {} } };
  let contradictDelete = false;
  let editOutcome: object | undefined;
  let futureDelete: object | undefined;
  let heldHistory: (() => void) | undefined;
  let onHeldChat: (() => void) | undefined;
  const firstLive = new Promise<ChannelMessage>(resolve => client.once('ready', () => client.once('live', resolve)));
  client.on('live', value => live.push(value));
  server.on('connection', (socket, request) => socket.on('message', raw => {
    try {
      const command = JSON.parse(raw.toString()); commands.push(command.type);
      if (command.type === 'join') {
        expect(command).toMatchObject(PRODUCT_VERSION);
        expect(command).not.toHaveProperty('ownerKey');
        const state = snapshotSchema.parse({
          channel: { id: randomUUID(), name: 'Fixture', icon: 'couch', ownerId: owner, roomCreationPolicy: 'ordinary', askUnnamedMemberName: false, hostingMode: 'lightweight', historyWindow: 100, userCount: 2,
            rooms: [{ id: 'room', name: 'Room', icon: 'couch', creatorId: owner, access: 'public', hidden: false,
              hasPassword: false, voiceBitrate: 64000, relayCapacity: 2, can: ["read"], available: true, reading: true,
              participantSessionIds: [local], lastMessageSeq: 1, fileActivity: [], capabilities: { attachments: true },
              delivery: { hostSessionId: host, bindingId: binding } }] },
          users: [{ id: user, name: 'Text fixture', version: '0'.repeat(64) }],
          sessions: [{ id: local, userId: user, online: true, ...PRODUCT_VERSION },
            { id: host, userId: owner, online: true, ...PRODUCT_VERSION }],
          publications: [], voice: [], subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [],
          files: [], pairs: [], iceServers: [],
        });
        const textState = { ...state, channel: { ...state.channel, futureTitle: 'Fixture', rooms: state.channel.rooms.map(room => ({
          ...room, delivery: { ...room.delivery, futureTransport: 'extra' },
        })) }, watchActivities: [{ id: randomUUID(), roomId: 'room', userId: user,
          sessionId: host, source: { kind: 'media', url: 'https://example.invalid/owned.mp4' },
          playback: { timeline: 'future-timeline', position: 0, paused: true, rate: 1, anchorTime: 0 }, viewers: [] }] };
        socket.send(JSON.stringify({ type: 'welcome', ...PRODUCT_VERSION, minor: PRODUCT_VERSION.minor + 1, credential: 'fixture-credential',
          sessionId: local, selfProfile: { ...state.users[0], avatar: null }, state: textState }));
        socket.send(JSON.stringify({ type: 'state', state: textState }));
        socket.send(JSON.stringify({ type: 'signal', payload: { futureMediaSignal: true } }));
        socket.on('message', raw => {
          try {
            const event = JSON.parse(raw.toString());
            if (event.type !== 'conversation') return;
            const { role, ...address } = JSON.parse(rust.verify_conversation(JSON.stringify(event.packet), host, JSON.stringify(textState)));
            expect(role).toBe("command");
            const request = event.packet;
            const reply = (record: object, field = "record") => {
              const packet = { ...address, sender: host, recipient: local, [field]: record, futurePacketHint: true };
              socket.send(JSON.stringify({ type: 'conversation', packet }));
            };
            if (request.command.type === 'history') {
              const deliverHistory = () => reply({ type: 'history_page', parts: ['inlineImages'], messages: [{ ...message, reactions: { revision: 0, counts: {} } }], hasMore: false, oldestSeq: 1, before: null });
              if (futureDelete || editOutcome) heldHistory = deliverHistory;
              else deliverHistory();
            } else if (request.command.type === 'edit_message') {
              expect(request.command).toEqual({ type: 'edit_message', messageSeq: message.seq, messageId: message.id, text: 'edited', mentions: [] });
              if (editOutcome) {
                reply(editOutcome);
                expect(heldHistory).toBeTypeOf('function');
                heldHistory!();
                heldHistory = undefined;
              } else {
                const edit = { type: 'message_edited', messageSeq: message.seq, messageId: message.id, text: 'edited', mentions: [], editedAt: 2 };
                reply(edit);
                reply(edit, 'notice');
              }
            } else if (request.command.type === 'delete_message') {
              expect(request.command).toEqual({ type: 'delete_message', messageSeq: message.seq, messageId: message.id });
              socket.send(JSON.stringify({ type: 'reply', requestId: address.requestId, result: { type: 'done' } }));
              socket.send(JSON.stringify({ type: 'reply', roomId: 'room', requestId: address.requestId, result: { type: 'done' } }));
              reply({ type: 'live_message', message }, 'notice');
              reply({ type: 'future_activity' }, 'notice');
              if (futureDelete) {
                expect(heldHistory).toBeTypeOf('function');
                reply(futureDelete);
                heldHistory!();
                heldHistory = undefined;
              }
              else if (contradictDelete) reply({ type: 'confirmed', message: storedMessage, inserted: false });
              reply({ type: 'message_deleted', messageSeq: message.seq });
            } else if (request.command.type === 'chat' && request.command.text === 'unknown-domain-result') {
              for (const [roomId, type] of [['room', 'done'], ['other', 'future_result'], ['room', 'future_result']]) {
                socket.send(JSON.stringify({ type: 'reply', roomId, requestId: address.requestId, result: { type } }));
              }
              reply({ type: 'confirmed', message: storedMessage, inserted: true });
            } else if (request.command.type === 'chat' && request.command.text === 'unrecognized') {
              reply({ type: 'future_chat_outcome' });
              reply({ type: 'confirmed', message: storedMessage, inserted: true });
            } else {
              expect(request.command).toMatchObject({ type: 'chat', text: 'notice', attachments: [] });
              if (onHeldChat) { onHeldChat(); onHeldChat = undefined; return; }
              reply({ type: 'confirmed', message: { ...storedMessage, text: 'notice' }, inserted: true });
              reply({ type: 'live_message', message: { ...message, text: 'live' } }, 'notice');
            }
          } catch (error) { errors.push(error); socket.terminate(); }
        });
      } else if (command.type === 'browse') {
        // One network read can contain both the Browse receipt and the first reader broadcast.
        const packet = ({ roomId: 'room', bindingId: binding,
          sender: host, recipient: local, requestId: randomUUID(), notice: { type: 'live_message', message } });
        request.socket.cork();
        socket.send(JSON.stringify({ type: 'reply', roomId: 'room', requestId: command.requestId, result: { type: 'done' } }));
        socket.send(JSON.stringify({ type: 'conversation', packet }));
        request.socket.uncork();
      } else if (command.type !== 'conversation') socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
    } catch (error) { errors.push(error); socket.terminate(); }
  }));
  try {
    await client.connect();
    expect(client.summary()).toMatchObject({ userId: user, roomId: 'room', available: true, reading: true, bindingId: binding });
    expect(await client.history()).toEqual({ parts: ['inlineImages'], messages: [{ ...message, reactions: { revision: 0, counts: {} } }], hasMore: false, oldestSeq: 1, before: null });
    expect(await firstLive).toEqual(message);
    const delivered = once(client, 'live');
    const confirmed = await client.chat('notice');
    expect(confirmed).toMatchObject({ text: 'notice' });
    await delivered;
    expect(live).toEqual([message, { ...message, text: 'live' }]);
    await expect(client.deleteOwnMessage({ ...confirmed, userId: owner })).rejects.toThrow('own_confirmed_message_required');
    await client.deleteOwnMessage(confirmed);
    expect(live.at(-1)).toEqual(message);
    const changed = once(client, 'edited');
    const edit = await client.editOwnMessage(confirmed, 'edited');
    expect(edit).toMatchObject({ messageId: message.id, text: 'edited', editedAt: 2 });
    expect(await changed).toEqual([edit]);
    for (const [record, code] of [
      [{ type: 'error', code: 'unsupported' }, 'unsupported'],
      [{ type: 'future_edit_outcome' }, 'unknown_outcome'],
    ] as const) {
      editOutcome = record;
      const [page] = await Promise.all([
        client.history(),
        expect(client.editOwnMessage(confirmed, 'edited')).rejects.toThrow(code),
      ]);
      expect(page.messages).toEqual([storedMessage]);
      expect(client.summary()).toMatchObject({ reading: true, bindingId: binding });
    }
    editOutcome = undefined;
    contradictDelete = true;
    const receipts: ChannelMessage[] = [];
    client.on('confirmed', value => receipts.push(value));
    await expect(client.chat('unknown-domain-result')).rejects.toThrow('unknown_outcome');
    await expect(client.chat('unrecognized')).rejects.toThrow('unknown_outcome');
    await expect(client.deleteOwnMessage(confirmed)).rejects.toThrow('invalid_response');
    expect(receipts).toEqual([]);
    for (const outcome of [
      { type: 'future_result' },
      { type: 'reaction', nonce: 5, event: { id: randomUUID(), occurredAt: 1, senderUserId: user, reaction: 'heart', target: { type: 'future_target' } } },
    ]) {
      futureDelete = outcome;
      const history = client.history();
      const [page] = await Promise.all([history, expect(client.deleteOwnMessage(confirmed)).rejects.toThrow('unknown_outcome')]);
      expect(page.messages).toEqual([storedMessage]);
      expect(commands.filter(command => command === 'join')).toHaveLength(1);
      expect(client.summary()).toMatchObject({ reading: true, bindingId: binding });
    }
    // Explicit reconnect terminates the replaced socket and rejects pending commands without replay.
    const arrived = new Promise<void>(resolve => { onHeldChat = resolve; });
    const send = client.chat('notice');
    await arrived;
    const sendRejected = expect(send).rejects.toThrow('disconnected');
    await client.reconnect();
    await sendRejected;
    expect(receipts).toEqual([]);
    expect(live.filter(entry => entry.text === 'live')).toHaveLength(1);
    await client.stop();
    expect(commands).toEqual(['join', 'browse', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'conversation', 'join', 'browse', 'leave']);
    expect(errors).toEqual([]);
  } finally {
    await client.stop();

    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a rejected room selection can be retried without exposing or mixing unconfirmed rooms', async () => {
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  const userId = randomUUID();
  let sessionId = randomUUID();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const origin = 'http://127.0.0.1:' + address.port;
  const client = new TextParticipant({ url: origin.replace('http:', 'ws:') + '/channel', origin, name: 'Text fixture' });
  const ready: ReturnType<typeof client.summary>[] = [];
  client.on('ready', summary => ready.push(summary));
  const live: ChannelMessage[] = [];
  client.on('live', message => live.push(message));
  const credentialOwners: ReturnType<typeof client.summary>[] = [];
  client.on('credential', () => credentialOwners.push(client.summary()));
  const state = (reading: boolean) => ({ channel: { hostingMode: 'hosted',
    rooms: [{ id: 'valid', can: ["read"], available: true, reading }] }, sessions: [] });
  server.on('connection', socket => socket.on('message', raw => {
    const command = JSON.parse(raw.toString());
    if (command.type === 'join') {
      socket.send(JSON.stringify({ type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture-credential',
        sessionId, selfProfile: { id: userId }, state: state(false) }));
    } else if (command.type === 'browse' && command.roomId === 'missing') {
      socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'error', code: 'room_unavailable' } }));
    } else if (command.type === 'browse' && command.roomId === 'other') {
      const delivery = { hostSessionId: randomUUID(), bindingId: randomUUID() };
      const room = { id: 'other', can: ['read'], available: true, reading: true, delivery };
      socket.send(JSON.stringify({ type: 'state', state: { channel: { hostingMode: 'hosted', rooms: [room] },
        sessions: [{ id: delivery.hostSessionId, ...PRODUCT_VERSION }] } }));
      socket.send(JSON.stringify({ type: 'reply', roomId: room.id, requestId: command.requestId, result: { type: 'future_result' } }));
      socket.send(JSON.stringify({ type: 'conversation', packet: { roomId: room.id, bindingId: delivery.bindingId,
        sender: delivery.hostSessionId, recipient: sessionId, requestId: randomUUID(), notice: { type: 'live_message',
          message: { id: randomUUID(), seq: 1, userId: randomUUID(), text: 'other room', time: 1, attachments: [] } } } }));
    } else if (command.type === 'browse' && command.roomId === 'valid') {
      socket.send(JSON.stringify({ type: 'state', state: state(true) }));
      socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
    } else if (command.type === 'set_profile' || command.type === 'leave') {
      socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
    }
  }));
  try {
    await client.connect();
    expect(credentialOwners).toMatchObject([{ userId, sessionId }]);
    await expect(client.browse('missing')).rejects.toThrow('room_unavailable');
    await Promise.all([
      expect(client.browse('other')).rejects.toThrow('unknown_outcome'),
      client.setProfile({ name: 'Updated' }),
    ]);
    expect(live).toEqual([]);
    expect(client.summary()).toMatchObject({ roomId: undefined, reading: false });
    expect(ready).toEqual([]);

    const browsing = client.browse('valid');
    expect(client.summary()).toMatchObject({ roomId: undefined, reading: false });
    await expect(client.browse('other')).rejects.toThrow('room_selection_pending');
    await browsing;
    expect(ready).toMatchObject([{ roomId: 'valid', reading: true }]);
    await expect(client.browse('other')).rejects.toThrow('room_already_selected');

    sessionId = randomUUID();
    await client.reconnect();
    expect(credentialOwners.at(-1)).toMatchObject({ userId, sessionId });
    expect(ready).toMatchObject([{ roomId: 'valid', reading: true }, { roomId: 'valid', reading: true }]);
  } finally {
    await client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('reconnect during stop preserves the socket until leave receives its reply', async () => {
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const client = new TextParticipant({ url: 'ws://127.0.0.1:' + address.port, origin: 'http://127.0.0.1' });
  try {
    const accepted = once(server, 'connection');
    const connected = client.connect();
    const [socket] = await accepted;
    await once(socket, 'message');
    socket.send(JSON.stringify({ type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture',
      sessionId: randomUUID(), selfProfile: { id: randomUUID() }, state: { channel: { hostingMode: 'hosted', rooms: [] }, sessions: [] } }));
    await connected;

    const received = once(socket, 'message');
    const stopped = client.stop().catch((error: Error) => error);
    const [raw] = await received;
    const leave = JSON.parse(raw.toString());
    expect(leave.type).toBe('leave');
    await expect(client.reconnect()).rejects.toThrow('closed');
    socket.send(JSON.stringify({ type: 'reply', requestId: leave.requestId, result: { type: 'done' } }));
    expect(await stopped).toBeUndefined();
  } finally {
    for (const socket of server.clients) socket.terminate();
    await client.stop().catch(() => {});
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('narrow conversation verification keeps authority required and records closed', async () => {
  const rust = await import('../crates/browser/pkg/piik_browser.js');
  await rust.default({ module_or_path: await readFile('crates/browser/pkg/piik_browser_bg.wasm') });
  const [host, local, binding] = Array.from({ length: 3 }, () => randomUUID());
  const address = { roomId: 'room', bindingId: binding, sender: host, recipient: local, requestId: 'reply' };
  const state = { channel: { rooms: [{ id: 'room', can: ["read"], available: true,
    delivery: { hostSessionId: host, bindingId: binding } }] }, sessions: [{ id: host, ...PRODUCT_VERSION }] };
  const record = { type: 'history_page', messages: [], hasMore: false, oldestSeq: null, before: null };
  const packet = (change = {}) => JSON.stringify({ ...address, ...change, record });
  const verify = (value: string, view: unknown = state) => rust.verify_conversation(value, local, JSON.stringify(view));
  expect(JSON.parse(verify(packet()))).toEqual({ role: "record", ...address, record });
  const hostedHere = { ...state, channel: { rooms: [{ ...state.channel.rooms[0], delivery: { hostSessionId: local, bindingId: binding } }] } };
  expect(() => verify(packet(), hostedHere)).toThrow();
  const nullRecord = JSON.stringify({ ...address, record: null });
  expect(() => verify(nullRecord)).toThrow();
  expect(() => verify(packet({ bindingId: randomUUID() }))).toThrow();
  expect(() => verify(packet({ recipient: randomUUID() }))).toThrow();
  for (const can of [[], undefined, 'read']) {
    expect(() => verify(packet(), { ...state, channel: { rooms: [{ ...state.channel.rooms[0], can }] } })).toThrow();
  }
  expect(() => verify(packet(), { ...state, sessions: [] })).toThrow();
  const futureRecord = JSON.stringify({ ...address, record: { type: 'future-conversation-record' } });
  expect(JSON.parse(verify(futureRecord))).toEqual({ role: "unknown_record", ...address });
  const futureNotice = JSON.stringify({ ...address, notice: { type: "future_notice" } });
  expect(JSON.parse(verify(futureNotice))).toEqual({ role: "ignored" });
  expect(() => verify(packet({ notice: { type: "future_notice" } }))).toThrow();
});

test('text pagination, replies and mentions use Core commands and host confirmations', async () => {
  const rust = await import('../crates/browser/pkg/piik_browser.js');
  await rust.default({ module_or_path: await readFile('crates/browser/pkg/piik_browser_bg.wasm') });
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  const [host, local, user, owner, binding] = Array.from({ length: 5 }, () => randomUUID());
  const room = new rust.RoomHost(rust.create_room_policy(JSON.stringify({ id: 'room', name: 'Room', icon: 'couch',
    creatorId: owner, access: 'public', hidden: false, password: null })));
  const pageSize = rust.history_page_size();
  const messages = Array.from({ length: pageSize + 1 }, (_, index) => {
    const seq = index + 1;
    return { id: randomUUID(), seq, userId: owner, text: `message ${seq}`, time: seq, attachments: [], reactions: { revision: 0, counts: {} } };
  });
  let malformedPage: 'empty-more' | undefined;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const client = new TextParticipant({ url: `ws://127.0.0.1:${address.port}`, origin: 'http://127.0.0.1', roomId: 'room', name: 'Text fixture' });
  const received: Record<string, unknown>[] = [], errors: unknown[] = [], live: ChannelMessage[] = [];
  client.on('live', message => live.push(message));
  server.on('connection', socket => socket.on('message', raw => {
    try {
      const command = JSON.parse(raw.toString());
      if (command.type === 'join') {
        room.dispatch(JSON.stringify({ now: 1, bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner, hostSessionId: host, revision: 1,
          endpoints: { [local]: { member: { userId: user }, connected: true, canUsePeerTransport: false } }, action: { type: 'sync' } }));
        room.finish();
        socket.send(JSON.stringify({ type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture-credential', sessionId: local,
          selfProfile: { id: user }, state: { channel: { hostingMode: 'lightweight', rooms: [{ id: 'room', can: ["read"], available: true, reading: true,
            delivery: { hostSessionId: host, bindingId: binding } }] }, sessions: [{ id: host, ...PRODUCT_VERSION }] } }));
      } else if (command.type === 'conversation') {
        const request = command.packet;
        received.push(request.command);
        const prepared = JSON.parse(room.prepare_peer(JSON.stringify(command.packet), 10n));
        let result = prepared.work;
        if (result.Ok?.type === 'history') {
          const work = result.Ok.value;
          if (work.type === 'read') {
            const page = new rust.HistoryPage(JSON.stringify(work.inlineImages));
            for (const message of messages.filter(message => work.before == null || message.seq < work.before).slice(-pageSize).reverse())
              page.push(JSON.stringify(message));
            result = { Ok: { type: 'history', value: JSON.parse(page.finish(1n, work.before == null ? undefined : BigInt(work.before))) } };
          } else {
            try {
              const confirmation = JSON.parse(rust.prepare_confirmation(JSON.stringify(work.draft), JSON.stringify({ type: 'new',
                lastSeq: messages.length, reply: messages.find(message => message.seq === work.draft.reply?.seq) })));
              result = { Ok: { type: 'history', value: confirmation } };
            } catch (error) { result = { Err: String(error) }; }
          }
        }
        const { replies } = JSON.parse(room.finish_peer(JSON.stringify(prepared.address), JSON.stringify(result)));
        for (const reply of replies) {
          if (reply.record.type === 'history_page' && malformedPage === 'empty-more') reply.record.hasMore = true;
          socket.send(JSON.stringify({ type: 'conversation', packet: (reply) }));
        }
      } else socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
    } catch (error) { errors.push(error); socket.terminate(); }
  }));
  try {
    await client.connect();
    const latestPage = await client.history();
    let page = latestPage;
    expect(page).toMatchObject({ parts: ['inlineImages'], hasMore: true, oldestSeq: 1, before: null });
    expect(page.messages.map(message => message.seq)).toEqual(messages.slice(1).map(message => message.seq));
    const sequences = page.messages.map(message => message.seq);
    let pages = 1;
    while (page.hasMore) {
      page = await client.history(page.messages[0].seq);
      sequences.unshift(...page.messages.map(message => message.seq));
      pages++;
    }
    expect(pages).toBe(2);
    expect(sequences).toEqual(messages.map(message => message.seq));
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(page).toMatchObject({ hasMore: false, oldestSeq: 1, before: 2 });
    expect(await client.history(1)).toEqual({ parts: ['inlineImages'], messages: [], hasMore: false, oldestSeq: 1, before: 1 });
    const options = { mentions: [{ userId: owner, start: 0, end: 7, extra: 'discard' }],
      reply: { seq: 2, messageId: messages[1].id, notify: true, extra: 'discard' }, nonce: 'caller-send', text: 'override', extra: 'discard' };
    const confirmed = await client.chat('@friend hi', options);
    expect(confirmed).toMatchObject({ userId: user, text: '@friend hi', mentions: [{ userId: owner, start: 0, end: 7 }],
      reply: { seq: 2, userId: owner, text: 'message 2', notify: true } });
    expect(received[1]).toEqual({ type: 'history', before: 2, parts: ['inlineImages'] });
    expect(received[3]).toEqual({ type: 'chat', text: '@friend hi', attachments: [], nonce: expect.any(String),
      mentions: [{ userId: owner, start: 0, end: 7 }], reply: { seq: 2, messageId: messages[1].id, notify: true } });
    expect(received[3].nonce).toBe(options.nonce);
    await expect(client.chat('plain', { mentions: [{ userId: owner, start: 0, end: 5 }] })).rejects.toThrow('invalid_mentions');
    await expect(client.chat('reply', { reply: { seq: 99, messageId: randomUUID(), notify: false } })).rejects.toThrow('message_unavailable');
    await expect(client.history(-1)).rejects.toThrow('invalid_conversation');
    await expect(client.chat('reply', { reply: { seq: 1, messageId: '', notify: false } })).rejects.toThrow('invalid_conversation');
    expect(await client.history(1)).toEqual({ parts: ['inlineImages'], messages: [], hasMore: false, oldestSeq: 1, before: 1 });
    expect(await client.history(2, { parts: [] })).toMatchObject({ parts: [], before: 2, messages: [{ seq: 1 }] });
    expect(received.at(-1)).toEqual({ type: 'history', before: 2 });
    malformedPage = 'empty-more';
    await expect(client.history(1)).rejects.toThrow('incomplete_history');
    expect(live).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await client.stop(); room.free();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('text retries keep one nonce across a lost confirmation and address the current host binding', async () => {
  const rust = await import('../crates/browser/pkg/piik_browser.js');
  await rust.default({ module_or_path: await readFile('crates/browser/pkg/piik_browser_bg.wasm') });
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  const [host, local, user, owner] = Array.from({ length: 4 }, () => randomUUID());
  const policy = rust.create_room_policy(JSON.stringify({ id: 'room', name: 'Room', icon: 'couch',
    creatorId: owner, access: 'public', hidden: false, password: null }));
  let room: InstanceType<typeof rust.RoomHost> | undefined, binding: string, loseConfirmation = true;
  let original: StoredMessage | undefined;
  // The fixture supplies stored rows; Core owns validation, confirmations and live records.
  const stored = new Map<string, StoredMessage>(), broadcasts: ChannelMessage[] = [], errors: unknown[] = [];
  const confirmedEvents: StoredMessage[] = [];
  const directReplies: number[] = [];
  const attempts: { requestId: string; bindingId: string; nonce: string }[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const client = new TextParticipant({ url: `ws://127.0.0.1:${address.port}`, origin: 'http://127.0.0.1', roomId: 'room', name: 'Retry fixture' });
  client.on('confirmed', message => confirmedEvents.push(message));
  server.on('connection', socket => socket.on('message', raw => {
    try {
      const command = JSON.parse(raw.toString());
      if (command.type === 'join') {
        room?.free(); room = new rust.RoomHost(policy); binding = randomUUID();
        room.dispatch(JSON.stringify({ now: 1, bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner, hostSessionId: host, revision: 1,
          endpoints: { [local]: { member: { userId: user }, connected: true, canUsePeerTransport: false } }, action: { type: 'sync' } }));
        room.finish();
        socket.send(JSON.stringify({ type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture-credential', sessionId: local,
          selfProfile: { id: user }, state: { channel: { hostingMode: 'lightweight', rooms: [{ id: 'room', can: ["read"], available: true, reading: true,
            delivery: { hostSessionId: host, bindingId: binding } }] }, sessions: [{ id: host, ...PRODUCT_VERSION }] } }));
      } else if (command.type === 'conversation') {
        const request = command.packet;
        attempts.push({ requestId: request.requestId, bindingId: request.bindingId, nonce: request.command.nonce });
        const prepared = JSON.parse(room!.prepare_peer(JSON.stringify(command.packet), 10n));
        let result = prepared.work;
        if (result.Ok?.type === 'history') {
          const work = result.Ok.value, key = JSON.stringify([work.roomId, work.draft.userId, work.draft.nonce]);
          const previous = stored.get(key);
          const confirmation = JSON.parse(rust.prepare_confirmation(JSON.stringify(work.draft), JSON.stringify(previous
            ? { type: 'existing', message: previous } : { type: 'new', lastSeq: stored.size })));
          if (confirmation.inserted) stored.set(key, confirmation.message);
          result = { Ok: { type: 'history', value: confirmation } };
        }
        const { replies, broadcast } = JSON.parse(room!.finish_peer(JSON.stringify(prepared.address), JSON.stringify(result)));
        if (broadcast?.notice.type === 'live_message') broadcasts.push(broadcast.notice.message);
        directReplies.push(replies.length);
        for (const reply of replies) if (reply.record.type === 'confirmed') original ??= reply.record.message;
        if (loseConfirmation) { loseConfirmation = false; socket.terminate(); }
        else for (const reply of replies) socket.send(JSON.stringify({ type: 'conversation',
          packet: (reply) }));
      } else socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
    } catch (error) { errors.push(error); socket.terminate(); }
  }));
  try {
    await client.connect();
    const nonce = randomUUID();
    await expect(client.chat('one business send', { nonce })).rejects.toThrow('disconnected');
    expect(stored.size).toBe(1);
    const [key, row] = [...stored.entries()][0];
    const retained = { ...row, reactions: { revision: 2, counts: { heart: 2 } } };
    stored.set(key, retained);
    await client.reconnect();
    expect(await client.chat('one business send', { nonce })).toEqual(retained);
    expect(confirmedEvents).toEqual([retained]);
    expect(directReplies).toEqual([1, 1]);
    expect(attempts.slice(0, 2).map(attempt => attempt.nonce)).toEqual([nonce, nonce]);
    expect(attempts[1].requestId).not.toBe(attempts[0].requestId);
    expect(attempts[1].bindingId).not.toBe(attempts[0].bindingId);
    expect(stored.size).toBe(1);
    const { reactions, ...body } = original!;
    expect(reactions).toEqual({ revision: 0, counts: {} });
    expect(broadcasts).toEqual([body]);
    const first = await client.chat('ordinary new send'), second = await client.chat('ordinary new send');
    expect(first.id).not.toBe(second.id);
    expect(attempts[2].nonce).not.toBe(attempts[3].nonce);
    for (const invalid of ['', 'n'.repeat(129)])
      await expect(client.chat('invalid nonce', { nonce: invalid })).rejects.toThrow('invalid_message');
    expect(stored.size).toBe(3);
    expect(broadcasts).toHaveLength(3);
    expect(errors).toEqual([]);
  } finally {
    await client.stop(); room?.free();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('text message reactions use Core counted-history nonce semantics', async () => {
  const rust = await import('../crates/browser/pkg/piik_browser.js');
  await rust.default({ module_or_path: await readFile('crates/browser/pkg/piik_browser_bg.wasm') });
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  const [host, user, owner] = Array.from({ length: 3 }, () => randomUUID());
  let local = randomUUID(), binding = randomUUID(), revision = 0;
  const room = new rust.RoomHost(rust.create_room_policy(JSON.stringify({ id: 'room', name: 'Room', icon: 'couch',
    creatorId: owner, access: 'public', hidden: false, password: null })));
  const message = { id: randomUUID(), seq: 1, userId: owner, text: 'react here', time: 1, attachments: [] };
  let stored = { ...message, reactions: { revision: 0, counts: {} as Record<string, number> } };
  let now = 1000;
  const state = () => ({ channel: { hostingMode: 'lightweight', rooms: [{ id: 'room', can: ["read"], available: true, reading: true,
    delivery: { hostSessionId: host, bindingId: binding } }] }, sessions: [{ id: host, ...PRODUCT_VERSION }] });
  const received: Record<string, unknown>[] = [], errors: unknown[] = [];
  const reactPackets: unknown[] = [];
  const process = (packet: unknown) => {
    const prepared = JSON.parse(room.prepare_peer(JSON.stringify(packet), BigInt(now)));
    let result = prepared.work;
    if (result.Ok?.type === 'history') {
      const work = result.Ok.value;
      if (work.type === 'react') {
        const confirmation = JSON.parse(rust.reaction_result(JSON.stringify(work), JSON.stringify(stored)));
        stored = { ...stored, reactions: { revision: confirmation.snapshot.revision, counts: confirmation.snapshot.counts } };
        result = { Ok: { type: 'history', value: confirmation } };
      } else {
        const page = new rust.HistoryPage(JSON.stringify(work.inlineImages)); page.push(JSON.stringify(stored));
        result = { Ok: { type: 'history', value: JSON.parse(page.finish(1n)) } };
      }
    }
    const { replies } = JSON.parse(room.finish_peer(JSON.stringify(prepared.address), JSON.stringify(result)));
    return replies as Array<{ record: Record<string, any> }>;
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  const client = new TextParticipant({ url: `ws://127.0.0.1:${address.port}`, origin: 'http://127.0.0.1', roomId: 'room', name: 'Text fixture' });
  server.on('connection', socket => socket.on('message', raw => {
    try {
      const command = JSON.parse(raw.toString());
      if (command.type === 'join') {
        room.dispatch(JSON.stringify({ now: 1, bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner, hostSessionId: host, revision: ++revision,
          endpoints: { [local]: { member: { userId: user }, connected: true, canUsePeerTransport: false } }, action: { type: 'sync' } }));
        room.finish();
        socket.send(JSON.stringify({ type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture-credential', sessionId: local,
          selfProfile: { id: user }, state: state() }));
      } else if (command.type === 'conversation') {
        const request = command.packet;
        received.push(request.command);
        if (request.command.type === 'react') reactPackets.push(command.packet);
        const replies = process(command.packet);
        for (const reply of replies) {
          socket.send(JSON.stringify({ type: 'conversation', packet: (reply) }));
        }
      } else socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
    } catch (error) { errors.push(error); socket.terminate(); }
  }));
  try {
    await client.connect();
    const first = await client.react(1, message.id, 'heart');
    expect(first.snapshot.messageId).toBe(message.id);
    expect(first.event?.target.messageId).toBe(message.id);
    expect(first).toMatchObject({ type: 'reaction', nonce: 1, event: { senderUserId: user, reaction: 'heart' },
      snapshot: { type: 'message', messageSeq: 1, revision: 1, counts: { heart: 1 } } });
    expect(process(reactPackets[0])[0].record).toMatchObject({ nonce: 1, event: null, snapshot: { revision: 1, counts: { heart: 1 } } });
    await expect(client.react(1, message.id, 'heart')).rejects.toThrow('rate_limited');
    expect(stored.reactions).toEqual({ revision: 1, counts: { heart: 1 } });
    now += 1000;
    expect(await client.react(1, message.id, 'heart')).toMatchObject({ nonce: 3, snapshot: { revision: 2, counts: { heart: 2 } } });
    await client.reconnect(); now += 1000;
    expect(await client.react(1, message.id, 'heart')).toMatchObject({ nonce: 4, snapshot: { counts: { heart: 3 } } });
    local = randomUUID();
    await client.reconnect(); now += 1000;
    expect(await client.react(1, message.id, 'heart')).toMatchObject({ nonce: 1, snapshot: { counts: { heart: 4 } } });
    expect((await client.history()).messages).toEqual([{ ...message, reactions: { revision: 4, counts: { heart: 4 } } }]);
    expect(received.filter(command => command.type === 'react').map(command => command.nonce)).toEqual([1, 2, 3, 4, 1]);
    expect(received.every(command => ['react', 'history'].includes(command.type as string))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await client.stop(); room.free();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('reconnect terminates half-open OPEN and held-upgrade CONNECTING sockets cleanly without replaying pending commands', async () => {
  const { TextParticipant } = await import('../crates/browser/node/text-participant');
  // Compile-time check that package root exports match public method/event types.
  const recoveredProfile: SdkProfileUpdate = { name: 'Recovered' };
  const _edit: SdkTextMessageEdit | null = null;
  const _stored: SdkStoredMessage | null = null;
  void [_edit, _stored];

  const userId = randomUUID();
  const state = { channel: { hostingMode: 'hosted', rooms: [] }, sessions: [] };

  // 1. Half-open OPEN socket (peer pauses TCP reads and never replies to Close).
  const halfOpenServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(halfOpenServer, 'listening');
  const halfOpenAddr = halfOpenServer.address();
  if (!halfOpenAddr || typeof halfOpenAddr === 'string') throw new Error('Expected loopback port');
  const halfOpenClient = new TextParticipant({
    url: `ws://127.0.0.1:${halfOpenAddr.port}`,
    origin: 'http://127.0.0.1',
  });
  let halfOpenConnections = 0;
  let halfOpenProfileUpdates = 0;
  let stalledTcp: Duplex | undefined;
  halfOpenServer.on('connection', (socket, request) => {
    halfOpenConnections++;
    const sessionId = randomUUID();
    socket.on('message', raw => {
      const command = JSON.parse(raw.toString());
      if (command.type === 'join') {
        socket.send(JSON.stringify({
          type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture',
          sessionId, selfProfile: { id: userId }, state,
        }));
        if (halfOpenConnections === 1) stalledTcp = request.socket;
      } else if (command.type === 'set_profile') {
        halfOpenProfileUpdates++;
        socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
      } else if (command.type === 'leave') {
        socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
      }
    });
  });
  try {
    await halfOpenClient.connect();
    const firstSession = halfOpenClient.summary().sessionId;
    expect(stalledTcp).toBeDefined();
    stalledTcp!.pause();
    const pending = halfOpenClient.setProfile({ name: 'Stalled' });
    const pendingRejected = expect(pending).rejects.toThrow('disconnected');
    await halfOpenClient.reconnect();
    await pendingRejected;
    expect(halfOpenConnections).toBe(2);
    expect(halfOpenClient.summary().sessionId).not.toBe(firstSession);
    expect(halfOpenProfileUpdates).toBe(0);
    await halfOpenClient.setProfile(recoveredProfile);
    expect(halfOpenProfileUpdates).toBe(1);
  } finally {
    stalledTcp?.destroy();
    await halfOpenClient.stop().catch(() => {});
    for (const socket of halfOpenServer.clients) socket.terminate();
    await new Promise<void>(resolve => halfOpenServer.close(() => resolve()));
  }

  // 2. Socket still in CONNECTING (HTTP upgrade held open by server).
  const httpServer = createServer();
  const wsServer = new WebSocketServer({ noServer: true });
  let upgrades = 0;
  let connectingProfileUpdates = 0;
  let heldUpgrade: Duplex | undefined;
  let upgradeArrived!: () => void;
  const firstUpgrade = new Promise<void>(resolve => { upgradeArrived = resolve; });
  httpServer.on('upgrade', (request, socket, head) => {
    upgrades++;
    if (upgrades === 1) {
      heldUpgrade = socket;
      upgradeArrived();
      return;
    }
    wsServer.handleUpgrade(request, socket, head, ws => wsServer.emit('connection', ws, request));
  });
  wsServer.on('connection', socket => {
    socket.on('message', raw => {
      const command = JSON.parse(raw.toString());
      if (command.type === 'join') {
        socket.send(JSON.stringify({
          type: 'welcome', ...PRODUCT_VERSION, credential: 'fixture',
          sessionId: randomUUID(), selfProfile: { id: userId }, state,
        }));
      } else if (command.type === 'set_profile') {
        connectingProfileUpdates++;
        socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
      } else if (command.type === 'leave') {
        socket.send(JSON.stringify({ type: 'reply', requestId: command.requestId, result: { type: 'done' } }));
      }
    });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const httpAddr = httpServer.address();
  if (!httpAddr || typeof httpAddr === 'string') throw new Error('Expected loopback port');
  const connectingClient = new TextParticipant({
    url: `ws://127.0.0.1:${httpAddr.port}`,
    origin: 'http://127.0.0.1',
  });
  try {
    const firstConnect = connectingClient.connect().catch((error: Error) => error);
    await firstUpgrade;
    await connectingClient.reconnect();
    expect(await firstConnect).toBeInstanceOf(Error);
    expect(upgrades).toBe(2);
    expect(connectingClient.summary().userId).toBe(userId);
    await connectingClient.setProfile({ name: 'AfterUpgrade' });
    expect(connectingProfileUpdates).toBe(1);
  } finally {
    heldUpgrade?.destroy();
    await connectingClient.stop().catch(() => {});
    for (const socket of wsServer.clients) socket.terminate();
    await new Promise<void>(resolve => wsServer.close(() => httpServer.close(() => resolve())));
  }
});
