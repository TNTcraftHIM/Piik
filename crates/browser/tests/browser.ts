import { transitPolicy } from "../../../tests/fixtures/room-host-input";
import moderatedHistory from "../../core/tests/fixtures/moderated-history.json";
import { FileStore } from "../../../src/client/channel/file-store";
import { checkPlaybackWindowControls } from "./playback-window";
import { checkQualityKeyboardDraft } from "./quality-keyboard";
import { checkTransferStorage } from "./transfer-storage";
import { BrowserRoomHost, attachment_limits, createRoomPolicy, initializeRuntime, decode_control, encode_control, verify_conversation, type SentResult } from "../src/room-host";
import type { ChannelFilePlan, ConversationReply, ConversationPacket } from "../../../src/client/channel/protocol";
import { identityIconSchema } from "../../../src/client/channel/protocol";
import { IDENTITY_IMAGE_URL_BYTES } from "../../../src/shared/core-limits";
import { prepareInlineImage } from "../../../src/client/channel/image-preview";
import { encodeIdentityImage, openIdentityImage } from "../../../src/client/channel/identity-image";
import type { BackupHistoryRow, PeerDelivery } from "../src/hosting-contract";
import { QUALITY_PROFILES, screenVideoSettings } from "../../../src/client/media/quality";

declare global { interface Window { runBrowserRoomCheck(): Promise<object>; checkLauncherLayout(): Promise<object> } }
// Load the full page styles only after the room and playback checks.
window.checkLauncherLayout = async () => (await import("./launcher-layout")).checkLauncherLayout();
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function storedPolicies(database: string): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("rooms");
      const request = tx.objectStore("rooms").getAll();
      tx.oncomplete = () => resolve(request.result.map(record => record.policy));
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
interface Output {
  projection: {
    summary: { icon: string };
    capabilities: { attachments: boolean };
    participantSessionIds: string[];
    lastMessageSeq: number;
    publications: unknown[];
    voice: unknown[];
    views: Record<string, { can?: string[]; files: ChannelFilePlan[] }>;
  };
  reply: { result: { type: string; code?: string; key?: string; invitation?: { state: string; key?: string } } } | null;
}
window.runBrowserRoomCheck = async () => {
  const database = `piik-browser-room-check-${crypto.randomUUID()}`;
  await initializeRuntime();
  const downloaded = (file: string) => performance.getEntriesByType("resource")
    .some(entry => new URL(entry.name).pathname.endsWith("/" + file));
  check(!(await BrowserRoomHost.storedRoomIds(database)).length, "fresh Browser has no stored rooms");
  check(downloaded("piik_browser_bg.wasm") && !downloaded("piik_writer_bg.wasm"),
    "a participant can check storage without downloading the room writer");
  checkQualityKeyboardDraft();
  await checkPlaybackWindowControls();
  const owner = { userId: crypto.randomUUID() };
  const session = crypto.randomUUID(), connection = crypto.randomUUID();
  const peerSession = crypto.randomUUID(), peerMember = { ...owner, userId: crypto.randomUUID() };
  let bindingId = crypto.randomUUID();
  let revision = 0;
  const endpoints = { [session]: { member: owner, connected: true, canUsePeerTransport: true },
    [peerSession]: { member: peerMember, connected: true, canUsePeerTransport: true } };
  const policy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Browser-owned room", icon: "future-room_7", creatorId: owner.userId,
    access: "public", hidden: false });
  let host = await BrowserRoomHost.open(database, policy);
  check(downloaded("piik_writer_bg.wasm"), "creating a Browser room loads the writer");
  const { history_page_size, RoomHost } = await import("../pkg/piik_writer.js");
  check((await host.summary()).icon === "future-room_7", "unknown valid decorative key survives the shared policy and summary");
  const dispatch = async (command: object, signal?: AbortSignal, target = host, sessionId = session): Promise<Output> => target.dispatch({
    now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints,
    action: { type: "command", context: { connection, sessionId, requestId: crypto.randomUUID(), now: Date.now() }, command },
  }, { signal }) as Promise<Output>;
  const bindHost = async () => {
    await host.bind(bindingId);
    await host.dispatch({ now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints, action: { type: "sync" } });
  };
  const peerPacket = (command: object, binding = bindingId): ConversationPacket => ({
    roomId: host.roomId, bindingId: binding, sender: peerSession, recipient: session, requestId: crypto.randomUUID(), command,
  });
  const send = async (text: string, nonce: string, attachments: SentResult["message"]["attachments"] = [], signal?: AbortSignal) => {
    const { replies, broadcast } = await host.dispatchPeer(peerPacket({ type: "chat", text, nonce, attachments }), Date.now(), signal);
    const confirmation = replies[0]?.record;
    check(replies.length === 1 && confirmation?.type === "confirmed", "one peer send result");
    const { reactions, ...body } = confirmation.message;
    check(confirmation.inserted ? reactions.revision === 0 && broadcast?.notice.type === "live_message"
      && JSON.stringify(broadcast.notice.message) === JSON.stringify(body) : broadcast === null,
    "the shared broadcast rule emits only newly committed messages");
    return confirmation;
  };
  const history = async (before?: number) => {
    const replies = (await host.dispatchPeer(peerPacket({ type: "history", before: before ?? null }), Date.now())).replies;
    const end = replies[0].record;
    check(end?.type === "history_page", "peer history completes its page");
    const messages = end.messages;
    check(replies.length === 1 && messages.every(message => message.reactions), "one page contains each body and its reaction snapshot");
    return { messages, hasMore: end.hasMore, oldestSeq: end.oldestSeq, before: end.before };
  };
  async function checkReplyStorage() {
    const name = `${database}-replies`;
    const replyPolicy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Replies", icon: "couch", creatorId: owner.userId, access: "public", hidden: false });
    const otherPolicy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Other", icon: "couch", creatorId: owner.userId, access: "public", hidden: false });
    let current = await BrowserRoomHost.open(name, replyPolicy);
    const other = await BrowserRoomHost.open(name, otherPolicy);
    const binding = crypto.randomUUID(); let turn = 0;
    const sync = async (target = current) => {
      await target.bind(binding);
      return await target.dispatch({ now: Date.now(), bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++turn, endpoints, action: { type: "sync" } }) as Output;
    };
    const chat = (target: BrowserRoomHost, body: object, signal?: AbortSignal) => target.dispatchPeer(({
      roomId: target.roomId, bindingId: binding, sender: peerSession, recipient: session, requestId: crypto.randomUUID(),
      command: { type: "chat", attachments: [], ...body },
    }), Date.now(), signal).then(({ replies }) => replies);
    try {
      check((await sync()).projection.lastMessageSeq === 0, "reply room starts with an empty sequence"); await sync(other);
      const attachment = { id: crypto.randomUUID(), name: "original.txt", mediaType: "application/octet-stream", size: 1, sha256: "9".repeat(64) };
      const first = (await chat(current, { text: "Original author text", nonce: "original", attachments: [attachment] }))[0].record;
      check(first.type === "confirmed" && first.message.seq === 1, "reference message is committed before replying");
      const crossRoom = (await chat(other, { text: "Cross room", nonce: "cross-room", reply: { seq: 1, messageId: first.message.id, notify: true } }))[0].record;
      check(crossRoom.type === "error" && crossRoom.code === "message_unavailable", "reply lookup is scoped to the same room's IndexedDB key");
      const wrong = (await chat(current, { text: "Wrong target", nonce: "wrong-target", reply: { seq: 1, messageId: crypto.randomUUID(), notify: true } }))[0].record;
      check(wrong.type === "error" && wrong.code === "message_unavailable", "same sequence with a different message ID cannot be quoted");
      // Run the same storage requests and expected results as the SQLite test.
      const messageIds = new Map<string, string>();
      const summary = (message: SentResult["message"]) => ({
        seq: message.seq, ...(message.reply ? { replySeq: message.reply.seq } : {}),
      });
      for (const step of moderatedHistory) {
        let serialized = JSON.stringify(step.request);
        for (const [placeholder, id] of messageIds) serialized = serialized.replaceAll(placeholder, id);
        const request = JSON.parse(serialized);
        let actual: unknown;
        try {
          const result = await other["executeHistory"]({ ...request, roomId: other.roomId }, null);
          if (result.type === "sent") {
            const placeholder = "$" + result.message.seq;
            const previous = messageIds.get(placeholder);
            check(previous === undefined || previous === result.message.id, "shared history retry preserves message identity");
            messageIds.set(placeholder, result.message.id);
            actual = { type: "sent", inserted: result.inserted, text: result.message.text, ...summary(result.message) };
          } else if (result.type === "page") {
            actual = { type: "page", messages: result.messages.map(summary) };
          } else actual = result;
        } catch (error) { actual = { error: error instanceof Error ? error.message : String(error) }; }
        check(JSON.stringify(actual) === JSON.stringify(step.expect),
          `shared history ${request.type}: expected ${JSON.stringify(step.expect)}, got ${JSON.stringify(actual)}`);
      }
      const mentions = [{ userId: owner.userId, start: 3, end: 9 }];
      const replied = (await chat(current, { text: "Hi @Owner", nonce: "reply", mentions, reply: { seq: 1, messageId: first.message.id, notify: true } }))[0].record;
      check(replied.type === "confirmed" && replied.message.reply?.seq === 1 && "userId" in replied.message.reply && replied.message.reply.userId === peerMember.userId
        && replied.message.reply.text === "Original author text" && replied.message.reply.notify
        && JSON.stringify(replied.message.mentions) === JSON.stringify(mentions), "Core confirms mention ranges and derives reply author/excerpt from the stored original");
      const retried = (await chat(current, { text: "Changed", nonce: "reply", reply: { seq: 999, messageId: crypto.randomUUID(), notify: false } }))[0].record;
      check(retried.type === "confirmed" && !retried.inserted && JSON.stringify(retried.message) === JSON.stringify(replied.message),
        "a nonce retry returns the original reply without looking up the changed target");
      const cancellation = new AbortController(), add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) { const request = add.apply(this, args);
        if (this.name === "messages") request.addEventListener("success", () => cancellation.abort(), { once: true }); return request; };
      try { const cancelled = (await chat(current, { text: "Aborted reply", nonce: "aborted", reply: { seq: 1, messageId: first.message.id, notify: false } }, cancellation.signal))[0].record;
        check(cancelled.type === "error" && cancelled.code === "AbortError", "reply insert aborts before a confirmation is returned");
      } finally { IDBObjectStore.prototype.add = add; }
      check((await sync()).projection.lastMessageSeq === 2, "aborted reply cannot advance the confirmed sequence");
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      check((await sync()).projection.lastMessageSeq === 2, "reopen seeds the reply history without scanning it in the UI");
      const published: unknown[] = [];
      const run = (command: object, asOwner = false) => {
        const sender = asOwner ? session : peerSession;
        const packet = { roomId: current.roomId,
          bindingId: binding, sender, recipient: session, requestId: crypto.randomUUID(), command };
        return current.dispatchPeer(packet, Date.now(), undefined, output => published.push(output)).then(({ replies }) => replies);
      };
      const records = await run({ type: "history", before: null });
      check(records.some(reply => "record" in reply && reply.record.type === "history_page" && reply.record.messages.some(message => message.seq === 2
        && JSON.stringify(message.reply) === JSON.stringify(replied.message.reply))), "reopened history preserves the confirmed reply");
      const offered = await current.dispatch({ now: Date.now(), bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId,
        hostSessionId: session, revision: ++turn, endpoints, action: { type: "command", context: { connection,
          sessionId: peerSession, requestId: crypto.randomUUID(), now: Date.now() }, command: { type: "file_offer",
          roomId: current.roomId, messageSeq: 1, attachmentId: attachment.id, sha256: attachment.sha256, available: true } } }) as Output;
      check(offered.reply?.result.type === "done", "offer registered before the source message is deleted");
      const updatesBeforeDelete = published.length;
      const stale = await run({ type: "delete_message", messageSeq: 1, messageId: crypto.randomUUID() }, true);
      check(stale[0].record.type === "error" && stale[0].record.code === "message_unavailable" && published.length === updatesBeforeDelete,
        "late owner confirmation for another message leaves the current message and its offer intact");
      const deletion = await run({ type: "delete_message", messageSeq: 1, messageId: first.message.id });
      check(published.length === updatesBeforeDelete + 1 && !JSON.stringify(published[updatesBeforeDelete]).includes(attachment.id),
        "deleting an offered file publishes its removal to the directory");
      check(deletion[0]?.record.type === "message_deleted", "author deletes the original message");
      const late = await run({ type: "delete_message", messageSeq: 1, messageId: first.message.id }, true);
      check(late[0].record.type === "error" && late[0].record.code === "message_unavailable", "late owner confirmation cannot delete a tombstone");
      const redacted = await run({ type: "history", before: null });
      check(redacted.length === 1 && redacted[0].record.type === "history_page" && redacted[0].record.messages.length === 1 && redacted[0].record.messages[0].reply?.seq === 1 && !redacted[0].record.messages[0].reply.notify
        && redacted[0].record.messages[0].seq === 2, "deletion removes the body, reactions and embedded quote");
      const cleared = await run({ type: "clear_history", throughSeq: 2 }, true);
      check(cleared[0]?.record.type === "history_cleared", "room owner clears remaining history");
      const snapshot = await current.snapshot(), deleted: BackupHistoryRow[] = [];
      try { for await (const row of snapshot.rows) deleted.push(row); } finally { await snapshot.close(); }
      check(deleted.length === 2 && deleted.every(row => Object.keys(row).sort().join() === "retryKey,seq"),
        "moderated archive stores only sequence and opaque retry identity");
      const stage = await BrowserRoomHost.stage(name, replyPolicy);
      try { for (const row of deleted) await stage.append(row); await stage.replace(); } finally { await stage.close(); }
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      check((await sync()).projection.lastMessageSeq === 2, "empty restored archive preserves sequence floor");
      const empty = await run({ type: "history", before: null });
      check(empty.length === 1 && empty[0].record.type === "history_page" && empty[0].record.messages.length === 0, "reopened purged history is empty");
      const replay = (await chat(current, { text: "Original author text", nonce: "original" }))[0].record;
      check(replay.type === "error" && replay.code === "message_unavailable", "restored deletion rejects a stale send");


      const next = (await chat(current, { text: "New", nonce: "fresh" }))[0].record;
      check(next.type === "confirmed" && next.message.seq === 3, "post-restore send advances past deleted history");
      const owned = (await run({ type: "chat", text: "Owner message", nonce: "owner-only", attachments: [] }, true))[0].record;
      check(owned.type === "confirmed", "owner fixture is stored");
      const denied = await run({ type: "delete_message", messageSeq: owned.message.seq, messageId: owned.message.id });
      check(denied[0].record.type === "error" && denied[0].record.code === "forbidden", "matching message identity still requires delete authority");
      const backlog = (await run({ type: "chat", text: "Later owner message", nonce: "owner-later", attachments: [] }, true))[0].record;
      check(backlog.type === "confirmed", "later owner fixture is stored");
      const seek = async (after: number, seq: number | null) => {
        const records = await run({ type: "history_seek", after });
        const [reply] = records;
        check(records.length === 1 && JSON.stringify(reply.record) === JSON.stringify({ type: "history_seek_result", after, seq }),
          "seek returns exactly the first live sequence from another author after the exclusive boundary");
      };
      const advance = IDBCursor.prototype.continue;
      let advances = 0;
      IDBCursor.prototype.continue = function (...args) { advances++; return advance.apply(this, args); };
      try {
        await seek(0, owned.message.seq);
        check(advances === 1, "seek skips the restored tombstone prefix and stops after the reader's own message");
      } finally { IDBCursor.prototype.continue = advance; }
      await seek(owned.message.seq, backlog.message.seq);
      await seek(backlog.message.seq, null);

      const lateWrite = (await chat(current, { text: "Arrived after clear was selected", nonce: "late-clear",
        reply: { seq: owned.message.seq, messageId: owned.message.id, notify: false }, attachments: [attachment] }))[0].record;
      check(lateWrite.type === "confirmed" && lateWrite.message.reply?.seq === owned.message.seq, "late write quotes a message in the selected range");
      const partialClear = await run({ type: "clear_history", throughSeq: owned.message.seq }, true);
      check(partialClear[0]?.record.type === "history_cleared", "clear accepts the earlier selected boundary");
      const partialSnapshot = await current.snapshot(), retained: BackupHistoryRow[] = [];
      try { for await (const row of partialSnapshot.rows) retained.push(row); } finally { await partialSnapshot.close(); }
      check(retained.length === lateWrite.message.seq && retained.slice(0, owned.message.seq).every(row =>
        Object.keys(row).sort().join() === "retryKey,seq"), "snapshot retains only tombstones through the clear boundary");
      const restored = await BrowserRoomHost.stage(name, replyPolicy);
      try { for (const row of retained) await restored.append(row); await restored.replace(); } finally { await restored.close(); }
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      check((await sync()).projection.lastMessageSeq === lateWrite.message.seq, "partial clear and restore retain the latest committed sequence");
      const available = (await run({ type: "history", before: null }))
        .flatMap(reply => "record" in reply && reply.record.type === "history_page" ? reply.record.messages : []);
      check(available.length === 2 && available.some(message => message.id === backlog.message.id)
        && available.some(message => message.id === lateWrite.message.id && message.reply?.seq === owned.message.seq && !message.reply.notify && message.attachments[0]?.id === attachment.id),
      "post-boundary rows and attachment metadata survive restart and restore with the purged quote removed");

      const fixtureDb = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        // A page boundary is a stored sequence, not a row count. Other rooms already have history.
        const paging = await BrowserRoomHost.open(name, await createRoomPolicy({
          id: crypto.randomUUID(), name: "Snapshot pages", icon: "couch", creatorId: owner.userId, access: "public", hidden: false,
        }));
        try {
          const size = history_page_size();
          const expected: { seq: number; retryKey: string }[] = [];
          for (const count of [0, size, size + 1]) {
            if (count) await new Promise<void>((resolve, reject) => {
              const tx = fixtureDb.transaction("messages", "readwrite");
              tx.oncomplete = () => resolve();
              tx.onabort = () => reject(tx.error);
              while (expected.length < count) {
                const seq = expected.length * 2 + 1;
                const row = { seq, retryKey: "removed-" + seq };
                tx.objectStore("messages").add({ roomId: paging.roomId, ...row });
                expected.push(row);
              }
            });
            const snapshot = await paging.snapshot();
            try {
              const rows: BackupHistoryRow[] = [];
              for await (const row of snapshot.rows) rows.push(row);
              check(rows.length === count && rows.every((row, i) => row.seq === expected[i].seq
                && !("id" in row) && row.retryKey === expected[i].retryKey), "snapshot preserves sparse tombstones across page boundaries");
            } finally { await snapshot.close(); }
          }
          const prior = await paging.snapshot();
          try {
            const reader = prior.rows[Symbol.asyncIterator]();
            for (let i = 0; i < size; i++) {
              const row = await reader.next();
              check(!row.done && row.value.seq === expected[i].seq, "first page of prior snapshot");
            }
            const replacement = await paging.snapshot();
            try {
              await reader.next().then(() => { throw new Error("stale backup continued"); },
                error => check(error.message === "stale_backup", "superseded reader checks ownership before its next page"));
              await prior.close();
              const seqs: number[] = [];
              for await (const row of replacement.rows) seqs.push(row.seq);
              check(seqs.join() === expected.map(row => row.seq).join(), "prior close preserves the replacement snapshot");
            } finally { await replacement.close(); }
          } finally { await prior.close(); }
        } finally { await paging.close(); }
        // Queue a competing transaction before the host can ask for its next page.
        // A second handle to this database models the other tab; do not use timing delays.
        const page = history_page_size(), end = page + 2;
        for (const fault of ["rebind", "restore", "supersede", "cancel", "write", "cancel-replace", "write-replace"]) {
          const roomId = crypto.randomUUID();
          const policy = await createRoomPolicy({ id: roomId, name: "Backup race", icon: "couch", creatorId: owner.userId, access: "public", hidden: false });
          const source = await BrowserRoomHost.open(name, policy);
          const cancellation = new AbortController(), add = IDBObjectStore.prototype.add;
          const winner = crypto.randomUUID();
          const replaced = fault === "supersede" || fault.endsWith("-replace");
          const edit = (run: (tx: IDBTransaction) => void) => new Promise<void>((resolve, reject) => {
            const tx = fixtureDb.transaction(["rooms", "messages", "backup"], "readwrite");
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
            run(tx);
          });
          let competitor: Promise<void> | undefined;
          let injected = false;
          try {
            await edit(tx => {
              for (let seq = 1; seq <= end; seq++)
                tx.objectStore("messages").add({ roomId, seq, retryKey: "pending-" + seq });
            });
            const otherTab = await BrowserRoomHost.openExisting(name, roomId);
            try {
              const onSecondPage = fault.startsWith("cancel") || fault.startsWith("write");
              let firstPage: IDBTransaction | undefined;
              let cancelledPage: IDBTransaction | undefined, writesAfterCancel = 0;
              IDBObjectStore.prototype.add = function (...args) {
                if (cancelledPage === this.transaction && this.name === "backup") writesAfterCancel++;
                const request = add.apply(this, args);
                if (this.name !== "backup" || this.transaction.db.name !== name || injected) return request;
                if (args[0].seq === 1) firstPage = this.transaction;
                if (args[0].seq !== (onSecondPage ? page + 1 : 1)) return request;
                if (onSecondPage) check(firstPage && firstPage !== this.transaction, "the failed copy already committed one page");
                injected = true;
                if (fault === "rebind") competitor = otherTab.bind(crypto.randomUUID());
                if (fault === "restore") competitor = edit(tx => {
                  // Match install's new lineage and released binding. The old host was unbound too.
                  const rooms = tx.objectStore("rooms"), saved = rooms.get(roomId);
                  saved.onsuccess = () => rooms.put({ ...saved.result, historyLineage: crypto.randomUUID(), clearedThrough: 1 });
                  const messages = tx.objectStore("messages");
                  messages.delete(IDBKeyRange.bound([roomId], [roomId, Infinity]));
                  messages.add({ roomId, seq: 1, retryKey: "restored" });
                  tx.objectStore("backup").clear();
                });
                if (replaced) competitor = edit(tx => {
                  const backup = tx.objectStore("backup");
                  backup.clear();
                  backup.put({ seq: 0, stageId: winner, roomId: other.roomId });
                  backup.add({ seq: 1, retryKey: "winner" });
                });
                if (fault.startsWith("cancel")) { cancelledPage = this.transaction; cancellation.abort(); }
                if (fault.startsWith("write")) add.apply(this, args); // Duplicate key aborts the actual transaction.
                return request;
              };
              const problem = await source.snapshot(cancellation.signal).then(async snap => {
                await snap.close();
                throw new Error("partial snapshot returned for " + fault);
              }, (error: Error) => error);
              await competitor;
              check(injected, "reached the intended page for " + fault);
              if (fault.startsWith("cancel")) {
                check(writesAfterCancel === 0, "the next row of the same page was not added after cancellation");
                check(problem.name === "AbortError", "cancelled copy reports cancellation");
              } else if (fault.startsWith("write")) check(problem.name === "ConstraintError", "duplicate write rejected");
              else check(problem.message === (replaced ? "stale_backup" : "stale_room_host"), "stale copy rejected for " + fault);
            } finally { IDBObjectStore.prototype.add = add; await otherTab.close(); }
            const rows = await new Promise<unknown[]>((resolve, reject) => {
              const read = fixtureDb.transaction("backup").objectStore("backup").getAll();
              read.onsuccess = () => resolve(read.result);
              read.onerror = () => reject(read.error);
            });
            check(JSON.stringify(rows) === JSON.stringify(replaced
              ? [{ seq: 0, stageId: winner, roomId: other.roomId }, { seq: 1, retryKey: "winner" }] : []),
              "failure removed only its own work for " + fault);
          } finally { await source.close(); }

          const writer = await BrowserRoomHost.openExisting(name, roomId);
          const expected = fault === "restore" ? 2 : end + 1;
          const completed = await (async () => {
            await sync(writer);
            const result = (await chat(writer, { text: "After interruption", nonce: "after-" + fault }))[0].record;
            check(result.type === "confirmed" && result.message.seq === expected, "the current writer still commits after " + fault);
            return writer.snapshot();
          })().finally(() => writer.close());
          try {
            const seen: BackupHistoryRow[] = [];
            for await (const row of completed.rows) seen.push(row);
            check(seen.length === expected && seen.every((row, i) => row.seq === i + 1)
              && seen.every((row, i) => i === expected - 1 ? "id" in row && row.text === "After interruption"
                : !("id" in row) && row.retryKey === (fault === "restore" ? "restored" : "pending-" + row.seq)),
              "closed writer's snapshot contains one complete history for " + fault);
          } finally { await completed.close(); }
        }
        await new Promise<void>((resolve, reject) => {
          const tx = fixtureDb.transaction("messages", "readwrite");
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          const store = tx.objectStore("messages");
          for (let seq = lateWrite.message.seq + 1; seq <= 2100; seq++) {
            store.add({ ...backlog.message, roomId: current.roomId, seq, id: crypto.randomUUID(), nonce: "paging-" + seq,
              retryKey: "paging-" + seq, reactions: { revision: 0, counts: {} } });
          }
        });
      } finally { fixtureDb.close(); }
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      await sync();
      const largeClear = await run({ type: "clear_history", throughSeq: 2000 }, true);
      check(largeClear[0]?.record.type === "history_cleared", "clear commits a 2,000-row prefix");
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      await sync();
      advances = 0;
      IDBCursor.prototype.continue = function (...args) { advances++; return advance.apply(this, args); };
      try {
        const page = (await run({ type: "history", before: 2051 }))[0].record;
        check(page?.type === "history_page" && page.oldestSeq === 2001 && page.messages.length === 50 && !page.hasMore,
          "older page reaches the first live message after reopen");
        check(advances === 49, "older page cursor advances: " + advances);
        const emptyPage = (await run({ type: "history", before: 2001 }))[0].record;
        check(emptyPage?.type === "history_page" && emptyPage.oldestSeq === 2001 && emptyPage.messages.length === 0 && !emptyPage.hasMore
          && advances === 49, "exclusive paging at oldest returns empty without visiting the purged prefix");
        await seek(0, 2001);
        check(advances === 49, "seek from before the purge finds another author without advancing the cursor");
        advances = 0;
        const repeated = await run({ type: "clear_history", throughSeq: 1999 }, true);
        check(repeated[0]?.record.type === "history_cleared" && advances === 0,
          "repeating a confirmed clear does not scan the retained messages");
      } finally { IDBCursor.prototype.continue = advance; }

      const largeSnapshot = await current.snapshot(), largeRows: BackupHistoryRow[] = [];
      try { for await (const row of largeSnapshot.rows) largeRows.push(row); } finally { await largeSnapshot.close(); }
      const largeRestore = await BrowserRoomHost.stage(name, replyPolicy);
      try { for (const row of largeRows) await largeRestore.append(row); await largeRestore.replace(); } finally { await largeRestore.close(); }
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      await sync();
      advances = 0;
      IDBCursor.prototype.continue = function (...args) { advances++; return advance.apply(this, args); };
      try {
        const page = (await run({ type: "history", before: 2051 }))[0].record;
        check(page?.type === "history_page" && page.oldestSeq === 2001 && page.messages.length === 50 && !page.hasMore,
          "restored history retains the first live sequence");
        await seek(0, 2001);
        check(advances === 49, "restored paging and seek both skip the imported 2,000-row tombstone prefix");
      } finally { IDBCursor.prototype.continue = advance; }

      const firstLive = (await run({ type: "history", before: 2002 }))
        .flatMap(reply => "record" in reply && reply.record.type === "history_page" ? reply.record.messages : [])[0];
      check(firstLive?.seq === 2001, "first live row is available after clear");
      const deleteFirstLive = await run({ type: "delete_message", messageSeq: 2001, messageId: firstLive.id }, true);
      check(deleteFirstLive[0]?.record.type === "message_deleted", "owner can delete the first remaining row");
      const afterDelete = (await run({ type: "history", before: 2003 }))[0].record;
      check(afterDelete?.type === "history_page" && afterDelete.oldestSeq === 2002 && afterDelete.messages.length === 1 && !afterDelete.hasMore,
        "paging skips an isolated deletion above the clear boundary");
      const olderBackup = await BrowserRoomHost.stage(name, replyPolicy);
      try { for (const row of retained) await olderBackup.append(row); await olderBackup.replace(); } finally { await olderBackup.close(); }
      await current.close(); current = await BrowserRoomHost.open(name, replyPolicy);
      await sync();
      const afterRestore = (await run({ type: "history", before: null }))[0].record;
      check(afterRestore?.type === "history_page" && afterRestore.oldestSeq === backlog.message.seq && afterRestore.messages.length === 2,
        "restoring an earlier backup resets the clear boundary before the restored rows");
    } finally { await current.close(); await other.close(); await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); }); }
  }
  async function checkImageHistoryBudget() {
    const name = `${database}-image-pages`;
    const policy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Image pages", icon: "couch", creatorId: owner.userId, access: "public", hidden: false });
    const imageHost = await BrowserRoomHost.open(name, policy), binding = crypto.randomUUID();
    const packet = (command: object) => ({ roomId: imageHost.roomId,
      bindingId: binding, sender: peerSession, recipient: session, requestId: crypto.randomUUID(), command });
    try {
      await imageHost.bind(binding);
      await imageHost.dispatch({ now: Date.now(), bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: 1, endpoints, action: { type: "sync" } });
      const bytes = new Uint8Array(65536); bytes.set(new TextEncoder().encode("GIF89a"));
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const image = { id: crypto.randomUUID(), name: "image.gif", size: bytes.length, mediaType: "image/gif",
        sha256: Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") };
      bytes[bytes.length - 1] = 1; // The message carries distinct display bytes.
      const inline = { data: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")), mediaType: "image/gif", width: 1, height: 1 };
      for (let seq = 1; seq <= 7; seq++) {
        const replies = (await imageHost.dispatchPeer(packet({ type: "chat", text: "", nonce: `image-${seq}`, attachments: [image], inlineImages: { [image.id]: inline } }), Date.now())).replies;
        check(replies[0].record.type === "confirmed" && replies[0].record.message.seq === seq, "full-budget image is confirmed by the real shared Core and IndexedDB producer");
      }
      let before: number | null = null;
      const sizes: number[] = [], received: number[] = [];
      for (;;) {
        const replies: PeerDelivery["replies"] = (await imageHost.dispatchPeer(packet({ type: "history", before, parts: ["unknownPart", "inlineImages", "inlineImages"] }), Date.now())).replies;
        const end: ConversationReply["record"] = replies[0].record;
        check(end.type === "history_page" && end.parts?.join() === "inlineImages", "full pages report the one supported requested part");
        const bodies = end.messages;
        check(replies.length === 1 && bodies.every(body => body.reactions) && bodies.length <= 50 && end.before === before && end.oldestSeq === 1,
          "byte-bounded pages preserve rows, reactions and cursors");
        check(bodies.every(body => JSON.stringify(body.inlineImages?.[image.id]) === JSON.stringify(inline)), "pagination retains every thumbnail");
        check(bodies.reduce((total, body) => total + new TextEncoder().encode(JSON.stringify(body)).byteLength, 0) <= 256 * 1024,
          "message bodies remain within the 256 KiB history page budget");
        sizes.push(bodies.length); received.push(...bodies.map(body => body.seq));
        if (!end.hasMore) break;
        check(bodies.length > 0, "another image page advances its cursor"); before = bodies[0].seq;
      }
      check(sizes.join() === "2,2,2,1" && received.sort((a, b) => a - b).join() === "1,2,3,4,5,6,7",
        "real IndexedDB cursor pages match SQLite 2/2/2/1 without dropping a boundary row");
      for (const parts of [undefined, [], ["unknownPart"]]) {
        const [reply] = (await imageHost.dispatchPeer(packet({ type: "history", parts }), Date.now())).replies;
        const page = reply.record;
        check(page.type === "history_page" && page.parts === undefined && page.before === null && page.oldestSeq === 1 && !page.hasMore
          && page.messages.map(row => row.seq).join() === "1,2,3,4,5,6,7"
          && page.messages.every(row => !row.inlineImages && row.attachments[0].id === image.id && row.reactions.revision === 0),
          "base pages omit image data before budgeting and retain row order and metadata");
      }
      {
        const [reply] = (await imageHost.dispatchPeer(packet({ type: "history", parts: ["inlineImageInfo", "inlineImages"] }), Date.now())).replies;
        const page = reply.record, { data: _data, ...info } = inline;
        check(page.type === "history_page" && page.parts?.join() === "inlineImageInfo" && page.messages.length === 7 && !page.hasMore
          && page.messages.every(row => JSON.stringify(row.inlineImages) === JSON.stringify({ [image.id]: info })),
          "a page asked for picture information names every picture on one page, without its bytes");
      }
      for (const parts of [undefined, ["inlineImages"], ["inlineImageInfo"]]) {
        const [reply] = (await imageHost.dispatchPeer(packet({ type: "history", before: 1, parts }), Date.now())).replies;
        const page = reply.record;
        check(page.type === "history_page" && page.parts?.join() === parts?.join() && page.before === 1 && page.oldestSeq === 1
          && page.messages.length === 0 && !page.hasMore, "empty pages report the requested coverage they supply");
      }
      await imageHost.dispatch({ now: Date.now(), bindingId: binding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId,
        hostSessionId: session, revision: 2, endpoints, action: { type: "command",
          context: { connection, sessionId: peerSession, requestId: "read-images", now: Date.now() },
          command: { type: "browse", roomId: imageHost.roomId, active: true } } });
      const cleared = await imageHost.clearMedia(binding);
      check(cleared.throughSeq === 7 && cleared.historyLineage && cleared.replies.some(reply =>
        reply.recipient === peerSession && reply.notice.type === "room_media_cleared" && reply.notice.throughSeq === 7),
        "the writer commits the selected media prefix and addresses its update to the reader");
      const snapshot = await imageHost.snapshot();
      try {
        let count = 0;
        for await (const row of snapshot.rows) {
          check("id" in row && row.attachments[0].id === image.id && !row.inlineImages, "export keeps attachment metadata after media cleanup");
          count++;
        }
        check(count === 7, "media cleanup preserves every message");
      } finally { await snapshot.close(); }
      const gifData = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
      const gif = new File([Uint8Array.from(atob(gifData), character => character.charCodeAt(0))], "tiny.gif", { type: "image/gif" });
      const digest = await crypto.subtle.digest("SHA-256", await gif.arrayBuffer());
      const attachment = { ...image, id: crypto.randomUUID(), name: gif.name, size: gif.size,
        sha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") };
      const { maxInlineImageBytes, maxInlineImageEdge } = JSON.parse(attachment_limits());
      const thumbnail = await prepareInlineImage(gif, gif.type, maxInlineImageBytes, maxInlineImageEdge);
      check(thumbnail && thumbnail.data !== gifData && thumbnail.width === 1,
        "a tiny GIF gets distinct message-owned thumbnail bytes from the real browser encoder");
      const chat = { type: "chat", text: "", nonce: "small-gif", attachments: [attachment] };
      const fake = (await imageHost.dispatchPeer(packet({ ...chat, inlineImages: {
        [attachment.id]: { ...thumbnail, mediaType: gif.type, data: gifData },
      } }), Date.now())).replies;
      check(fake[0].record.type === "error" && fake[0].record.code === "invalid_inline_images",
        "the browser writer rejects an original relabelled as a thumbnail");
      const sent = (await imageHost.dispatchPeer(packet({ ...chat, inlineImages: { [attachment.id]: thumbnail } }), Date.now())).replies;
      check(sent[0].record.type === "confirmed" && sent[0].record.message.seq === 8, "the thumbnail is confirmed");
      const records = (await imageHost.dispatchPeer(packet({ type: "history", before: null, parts: ["inlineImages"] }), Date.now())).replies;
      check(records.some(reply => "record" in reply && reply.record.type === "history_page"
        && reply.record.messages.some(message => message.inlineImages?.[attachment.id]?.data === thumbnail.data)),
        "the writer returns the thumbnail from history without requesting the original");

      // Damage only this fixture's last stored thumbnail, leaving its attachment and message intact.
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction("messages", "readwrite");
          const store = tx.objectStore("messages");
          const read = store.get([imageHost.roomId, 8]);
          read.onsuccess = () => {
            const row = read.result;
            delete row.inlineImages[attachment.id].data;
            store.put(row);
          };
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      } finally { db.close(); }
      for (const parts of [["inlineImageInfo", "inlineImages"], ["inlineImages"]]) {
        const [reply] = (await imageHost.dispatchPeer(packet({ type: "history", parts }), Date.now())).replies;
        check(reply.record.type === "error" && reply.record.code === "storage_failed",
          "a stored thumbnail without bytes cannot be advertised or returned as a complete picture");
      }
      const [plain] = (await imageHost.dispatchPeer(packet({ type: "history" }), Date.now())).replies;
      check(plain.record.type === "history_page" && plain.record.messages.some(row =>
        row.seq === 8 && !row.inlineImages && row.attachments[0].id === attachment.id),
        "history without pictures still reads the attachment description");

    } finally { await imageHost.close(); await new Promise<void>((resolve, reject) => { const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); }); }
  }
  async function checkRestorePreservesExistingAuthority() {
    const name = `${database}-restore-authority`;
    const freshName = `${database}-restore-fresh`;
    const aliceSession = crypto.randomUUID(), aliceMember = { userId: crypto.randomUUID() };
    const bobSession = crypto.randomUUID(), bobMember = { userId: crypto.randomUUID() };
    const roomEndpoints = {
      [session]: { member: owner, connected: true, canUsePeerTransport: true },
      [aliceSession]: { member: aliceMember, connected: true, canUsePeerTransport: true },
      [bobSession]: { member: bobMember, connected: true, canUsePeerTransport: true },
    };
    const roomId = crypto.randomUUID();
    const initialPolicy = await createRoomPolicy({
      id: roomId, name: "Archive A", icon: "couch", creatorId: owner.userId,
      access: "private", hidden: false, password: "pass-a",
    });
    let room = await BrowserRoomHost.open(name, initialPolicy);
    let currentBinding = crypto.randomUUID(), turn = 0;
    const sync = async (target = room) => {
      await target.bind(currentBinding);
      return await target.dispatch({
        now: Date.now(), bindingId: currentBinding, hostingMode: "lightweight", transitPolicy,
        channelOwnerId: owner.userId, hostSessionId: session, revision: ++turn, endpoints: roomEndpoints,
        action: { type: "sync" },
      }) as Output;
    };
    const runCommand = async (command: object, sender = session, now = Date.now(), target = room): Promise<Output> => target.dispatch({
      now, bindingId: currentBinding, hostingMode: "lightweight", transitPolicy,
      channelOwnerId: owner.userId, hostSessionId: session, revision: ++turn, endpoints: roomEndpoints,
      action: { type: "command", context: { connection, sessionId: sender, requestId: crypto.randomUUID(), now }, command },
    }) as Promise<Output>;
    const sendAsOwner = async (text: string, nonce: string, target = room) => {
      const replies = (await target.dispatchPeer({
        roomId: target.roomId, bindingId: currentBinding, sender: session, recipient: session,
        requestId: crypto.randomUUID(), command: { type: "chat", text, nonce, attachments: [] },
      }, Date.now())).replies;
      check(replies[0]?.record.type === "confirmed", `owner message ${nonce} committed`);
    };
    const readHistory = async (target = room) => {
      const replies = (await target.dispatchPeer({
        roomId: target.roomId, bindingId: currentBinding, sender: session, recipient: session,
        requestId: crypto.randomUUID(), command: { type: "history", before: null },
      }, Date.now())).replies;
      const page = replies[0]?.record;
      check(page?.type === "history_page", "restore authority history page");
      return page.messages;
    };
    const captureSnapshot = async (target = room) => {
      const snap = await target.snapshot();
      const rows: BackupHistoryRow[] = [];
      try { for await (const row of snap.rows) rows.push(row); return { policy: snap.policy, rows }; }
      finally { await snap.close(); }
    };
    const restoreInto = async (dbName: string, snap: { policy: string; rows: BackupHistoryRow[] }) => {
      const stage = await BrowserRoomHost.stage(dbName, snap.policy);
      try { for (const row of snap.rows) await stage.append(row); await stage.replace(); }
      finally { await stage.close(); }
    };
    try {
      await sync();
      const k1 = (await runCommand({ type: "room_invite", roomId })).reply!.result.key!;
      check((await runCommand({ type: "enter_room", roomId, inviteKey: k1 }, aliceSession)).reply?.result.type === "done", "Alice joins via K1");
      await sendAsOwner("From A", "msg-a");
      const backupA = await captureSnapshot();

      const k2 = (await runCommand({ type: "room_invite", roomId })).reply!.result.key!;
      check((await runCommand({ type: "update_room", roomId, name: "Archive B", icon: "couch", access: "private", hidden: false, password: "pass-b" })).reply?.result.type === "done", "rotate password to B");
      check((await runCommand({ type: "enter_room", roomId, inviteKey: k2 }, bobSession)).reply?.result.type === "done", "Bob joins via K2");
      await sendAsOwner("From B", "msg-b");
      const backupB = await captureSnapshot();

      // Revoke Alice, hide room, rotate to K3 / pass-c.
      const revoked = await room.dispatch({
        now: Date.now(), bindingId: currentBinding, hostingMode: "lightweight", transitPolicy,
        channelOwnerId: owner.userId, hostSessionId: session, revision: ++turn, endpoints: roomEndpoints,
        action: { type: "revoke", context: { connection, sessionId: session, requestId: crypto.randomUUID(), now: Date.now() }, target: aliceMember },
      }) as Output;
      check(revoked.reply?.result.type === "done", "Alice revoked");
      const k3 = (await runCommand({ type: "room_invite", roomId })).reply!.result.key!;
      check((await runCommand({ type: "update_room", roomId, name: "Current Live", icon: "couch", access: "private", hidden: true, password: "pass-c" })).reply?.result.type === "done", "live room hides and rotates password");
      await sendAsOwner("From Live", "msg-live");

      // 1. Restore older backup A onto existing room: content & non-authority settings restore, existing authority stays intact.
      await restoreInto(name, backupA);
      await room.close();
      room = await BrowserRoomHost.openExisting(name, roomId);
      currentBinding = crypto.randomUUID();
      const afterA = await sync();
      check((await room.summary()).name === "Archive A", "restore A updates room name");
      check((await readHistory()).map(m => m.text).join(",") === "From A", "restore A restores archive A history");
      check(!afterA.projection.views[aliceSession]?.can?.includes("read") && !!afterA.projection.views[bobSession]?.can?.includes("read"), "restore A keeps Alice revoked and Bob admitted");
      check(await room.invitationKey(currentBinding, owner.userId) === k3, "restore A retains K3");
      check((await runCommand({ type: "enter_room", roomId, inviteKey: k1 }, aliceSession, 10_000)).reply?.result.code === "room_access_required", "old invite K1 stays rejected");
      check((await runCommand({ type: "enter_room", roomId, password: "pass-a" }, aliceSession, 20_000)).reply?.result.code === "room_access_required", "old password A stays rejected");

      // 2. Multi-backup cross-restore A -> B: K2 / pass-b never revive either.
      await restoreInto(name, backupB);
      await room.close();
      room = await BrowserRoomHost.openExisting(name, roomId);
      currentBinding = crypto.randomUUID();
      const afterB = await sync();
      check((await room.summary()).name === "Archive B" && (await room.summary()).hidden === true, "restore B updates name while preserving hidden");
      check((await readHistory()).map(m => m.text).join(",") === "From A,From B", "restore B restores archive B history");
      check(!afterB.projection.views[aliceSession]?.can?.includes("read") && !!afterB.projection.views[bobSession]?.can?.includes("read"), "restore B keeps Alice revoked and Bob admitted");
      check(await room.invitationKey(currentBinding, owner.userId) === k3, "restore B retains K3");
      check((await runCommand({ type: "enter_room", roomId, inviteKey: k2 }, aliceSession, 30_000)).reply?.result.code === "room_access_required", "old invite K2 stays rejected");
      check((await runCommand({ type: "enter_room", roomId, password: "pass-b" }, aliceSession, 40_000)).reply?.result.code === "room_access_required", "old password B stays rejected");

      // 3. Public backup over Private hidden room stays Private + hidden + K3, and stage.policy already reflects it for admission.
      const publicPolicy = await createRoomPolicy({ id: roomId, name: "Old Public", icon: "couch", creatorId: owner.userId, access: "public", hidden: false });
      const pubStage = await BrowserRoomHost.stage(name, publicPolicy);
      try {
        const stagedEffective = JSON.parse(pubStage.policy);
        check(stagedEffective.name === "Old Public" && stagedEffective.access === "private" && stagedEffective.hidden && stagedEffective.passwordHash != null,
          "staging a public backup over a private hidden room exposes the preserved private authority before admission");
        for (const row of backupA.rows) await pubStage.append(row);
        await pubStage.replace();
      } finally { await pubStage.close(); }
      await room.close();
      room = await BrowserRoomHost.openExisting(name, roomId);
      currentBinding = crypto.randomUUID();
      await sync();
      const afterPub = await room.summary();
      check(afterPub.name === "Old Public" && afterPub.access === "private" && afterPub.hidden && afterPub.hasPassword, "public backup cannot downgrade private hidden room");
      check(await room.invitationKey(currentBinding, owner.userId) === k3, "public backup retains existing K3");

      // 4. Private backup over currently Public room stays Public, and stage.policy exposes Public before admission.
      check((await runCommand({ type: "update_room", roomId, name: "Now Public", icon: "couch", access: "public", hidden: false })).reply?.result.type === "done", "switch room to public");
      const privStage = await BrowserRoomHost.stage(name, backupB.policy);
      try {
        const stagedEffective = JSON.parse(privStage.policy);
        check(stagedEffective.name === "Archive B" && stagedEffective.access === "public" && !stagedEffective.hidden && stagedEffective.passwordHash == null,
          "staging a private backup over a public room exposes the preserved public authority before admission");
        for (const row of backupB.rows) await privStage.append(row);
        await privStage.replace();
      } finally { await privStage.close(); }
      await room.close();
      room = await BrowserRoomHost.openExisting(name, roomId);
      currentBinding = crypto.randomUUID();
      await sync();
      const afterPriv = await room.summary();
      check(afterPriv.name === "Archive B" && afterPriv.access === "public" && !afterPriv.hidden && !afterPriv.hasPassword, "private backup cannot lock out a currently public room");

      // 4b. Concurrent policy mutation between stage() and replace() on the same binding fails before mutating IndexedDB.
      const racedStage = await BrowserRoomHost.stage(name, backupA.policy);
      try {
        for (const row of backupA.rows) await racedStage.append(row);
        check((await runCommand({ type: "update_room", roomId, name: "Changed Mid-Restore", icon: "couch", access: "private", hidden: true })).reply?.result.type === "done", "policy changes before replace");
        try { await racedStage.replace(); throw new Error("stale policy stage accepted"); }
        catch (error) { check(String(error).includes("room_host_conflict"), "policy change between stage and replace aborts before write"); }
      } finally { await racedStage.close(); }
      check((await readHistory()).map(m => m.text).join(",") === "From A,From B", "aborted raced stage leaves existing history untouched");

      // 5. Same roomId with different creatorId aborts before mutating anything.
      const foreignPolicy = await createRoomPolicy({ id: roomId, name: "Foreign", icon: "couch", creatorId: crypto.randomUUID(), access: "public", hidden: false });
      try { await restoreInto(name, { policy: foreignPolicy, rows: [] }); throw new Error("foreign creator accepted"); }
      catch (error) { check(String(error).includes("backup_room_mismatch"), "mismatched creatorId rejected before mutation"); }
      check((await readHistory()).map(m => m.text).join(",") === "From A,From B", "rejected mismatch preserves existing history");

      // 6. Fresh host with no existing room record adopts backup A's initial authority verbatim.
      await restoreInto(freshName, backupA);
      const fresh = await BrowserRoomHost.openExisting(freshName, roomId);
      try {
        const freshBinding = crypto.randomUUID();
        await fresh.bind(freshBinding);
        const synced = await fresh.dispatch({
          now: Date.now(), bindingId: freshBinding, hostingMode: "lightweight", transitPolicy,
          channelOwnerId: owner.userId, hostSessionId: session, revision: ++turn, endpoints: roomEndpoints,
          action: { type: "sync" },
        }) as Output;
        check(!!synced.projection.views[aliceSession]?.can?.includes("read") && !synced.projection.views[bobSession]?.can?.includes("read"), "fresh host restore adopts archive A grants");
        check(await fresh.invitationKey(freshBinding, owner.userId) === k1, "fresh host restore adopts archive A invite key");
      } finally { await fresh.close(); }
    } finally {
      await room.close();
      for (const dbName of [name, freshName]) {
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.deleteDatabase(dbName);
          request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
        });
      }
    }
  }
  try {
    const previousDatabase = `${database}-schema-previous`;
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(previousDatabase, 8);
      request.onupgradeneeded = () => { request.result.createObjectStore("retained").put("original", "marker"); };
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    old.close();
    try {
      try { await BrowserRoomHost.storedRoomIds(previousDatabase); throw new Error("old schema accepted"); }
      catch (error) { check(String(error).includes("unsupported_storage_version"), "previous private schema is explicitly rejected"); }
      const saved = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(previousDatabase, 8);
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      try {
        const marker = await new Promise(resolve => {
          const request = saved.transaction("retained").objectStore("retained").get("marker");
          request.onsuccess = () => resolve(request.result);
        });
        check(marker === "original", "rejecting the old schema does not clear its data");
      } finally { saved.close(); }
    } finally {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(previousDatabase);
        request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
      });
    }
    const newerDatabase = `${database}-schema-newer`;
    const currentVersion = (await indexedDB.databases()).find(entry => entry.name === database)?.version;
    check(currentVersion !== undefined, "the current room database has a schema version");
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(newerDatabase, currentVersion + 1);
      request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error);
    });
    try {
      try { await BrowserRoomHost.storedRoomIds(newerDatabase); throw new Error("newer schema accepted"); }
      catch (error) { check(String(error).includes("unsupported_storage_version"), "a newer private schema is reported as an unsupported version"); }
    } finally {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(newerDatabase);
        request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
      });
    }
    await bindHost();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const context = canvas.getContext("2d")!, pixels = context.createImageData(128, 128);
    let seed = 1;
    for (let index = 0; index < pixels.data.length; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; pixels.data[index] = seed >>> 24;
    }
    context.putImageData(pixels, 0, 0);
    const originalImage = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), "image/png"));
    const sourceRequest = new AbortController();
    const imageSource = await openIdentityImage(originalImage, sourceRequest.signal);
    const crop = { x: 0, y: 0, side: 128 };
    const icon = encodeIdentityImage(imageSource, crop);
    check(icon.length <= IDENTITY_IMAGE_URL_BYTES && identityIconSchema.safeParse(icon).success, "noisy image becomes bounded raster metadata");
    const decoded = new Image(); decoded.src = icon; await decoded.decode();
    check(decoded.naturalWidth <= 128 && decoded.naturalWidth === decoded.naturalHeight, "identity is a decodable square thumbnail");
    const originalEncode = HTMLCanvasElement.prototype.toDataURL;
    let png: string;
    HTMLCanvasElement.prototype.toDataURL = function () { return originalEncode.call(this, "image/png"); };
    try { png = encodeIdentityImage(imageSource, crop); }
    finally { HTMLCanvasElement.prototype.toDataURL = originalEncode; sourceRequest.abort(); }
    check(png.startsWith("data:image/png;") && png.length <= IDENTITY_IMAGE_URL_BYTES, "native PNG fallback also fits the identity budget");
    const imageChange = { type: "update_room", roomId: host.roomId, name: "Browser-owned room", icon: "future-room_7", picture: icon, access: "public", hidden: false };
    const imageSaved = await dispatch(imageChange);
    check(imageSaved.reply?.result.type === "done" && imageSaved.projection.summary.icon === "future-room_7" && !("picture" in imageSaved.projection.summary),
      "the room directory keeps only the preset after the picture is saved");
    const imageAbort = new AbortController(), originalRoomPut = IDBObjectStore.prototype.put;
    await host.dispatch({ now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints,
      action: { type: "command", context: { connection, sessionId: peerSession, requestId: "guest-browse", now: Date.now() },
        command: { type: "browse", roomId: host.roomId, active: true } } });
    let pendingSummary: ReturnType<BrowserRoomHost["summary"]> | undefined;
    let pendingReaders: Promise<string[]> | undefined;
    let closing: Promise<void> | undefined;
    IDBObjectStore.prototype.put = function (...args) {
      const request = originalRoomPut.apply(this, args);
      if (this.name === "rooms") request.addEventListener("success", () => {
        pendingSummary = host.summary();
        pendingReaders = host.broadcastRecipients(crypto.randomUUID());
        closing = host.close();
        imageAbort.abort();
      }, { once: true });
      return request;
    };
    try {
      check((await dispatch({ ...imageChange, name: "Pending rename", picture: png, access: "private" }, imageAbort.signal)).reply?.result.code === "AbortError",
        "failed image replacement does not confirm after IndexedDB put success");
    } finally { IDBObjectStore.prototype.put = originalRoomPut; }
    check((await pendingSummary)?.name === imageChange.name && (await pendingReaders)?.includes(peerSession),
      "reads queued during the failed write see the confirmed name and audience before close");
    await closing;
    const closedRead = await host.summary().catch((error: Error) => error.message);
    check(closedRead === "closed", "a closed host rejects new reads");
    host = await BrowserRoomHost.open(database, policy); await bindHost();
    const savedPolicyForHost = async () => (await storedPolicies(database))
      .map(value => JSON.parse(value)).find(policy => policy.id === host.roomId);
    check((await savedPolicyForHost()).picture === icon, "reopening preserves the committed picture after the replacement was aborted");
    await dispatch({ ...imageChange, picture: null });
    await host.close(); host = await BrowserRoomHost.open(database, policy); await bindHost();
    check((await host.summary()).icon === "future-room_7" && !(await savedPolicyForHost()).picture, "clearing the picture keeps the room preset");
    const finishFault = new Error("injected room completion failure");
    const originalFinish = RoomHost.prototype.finish;
    const committedName = "Committed before completion failure";
    RoomHost.prototype.finish = () => { throw finishFault; };
    try {
      const outcome = await dispatch({ ...imageChange, name: committedName }).catch(error => error);
      check(outcome === finishFault, "committed update propagates the original completion failure");
    } finally { RoomHost.prototype.finish = originalFinish; }
    await host.close(); host = await BrowserRoomHost.open(database, policy); await bindHost();
    check((await host.summary()).name === committedName, "reopening preserves the policy committed before completion failed");
    await dispatch({ ...imageChange, picture: null });
    try { await openIdentityImage(new Blob(["not an image"]), new AbortController().signal); throw new Error("invalid image accepted"); }
    catch (error) { check(String(error) !== "Error: invalid image accepted", "native decoder rejects unsupported image contents"); }
    const initial = await dispatch({ type: "browse", active: true, roomId: host.roomId });
    check(initial.reply?.result.type === "done", "browse confirms activity without reading history");
    check((await history()).messages.length === 0, "history is an explicit independent read");
    check(initial.projection.views[session].can?.includes("manage"), "room owner view comes from shared Rust");
    check(initial.projection.lastMessageSeq === 0, "a fresh Browser owner seeds an empty confirmed history");
    check(initial.projection.participantSessionIds.join() === session
      && initial.projection.publications.length === 0 && initial.projection.voice.length === 0
      && initial.projection.views[session].can?.includes("read") && initial.projection.views[peerSession].can?.includes("read"),
    "shared Rust projects reading activity to every authorized view without inventing a seat for an idle endpoint");
    check(Object.values(initial.projection.views).every(view => !('room' in view) && !('publications' in view) && !('voice' in view)),
      "recipient projections retain their scoped facts without duplicated room/live state");
    const privatePolicy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Hidden room", icon: "future-room_7", picture: png,
      creatorId: owner.userId, access: "private", hidden: true });
    const privateHost = await BrowserRoomHost.open(database, privatePolicy);
    const privateSummary = await privateHost.summary();
    check(JSON.parse(privatePolicy).picture === png && privateSummary.icon === "future-room_7" && !("picture" in privateSummary),
      "WASM room creation retains the picture and returns only its decorative key in the summary");
    await privateHost.bind(bindingId);
    try {
      const guestSession = crypto.randomUUID();
      const output = await privateHost.dispatch({ now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision,
        endpoints: { ...endpoints, [guestSession]: { member: { ...owner, userId: crypto.randomUUID() }, connected: true, canUsePeerTransport: true } },
        action: { type: "command", context: { connection, sessionId: guestSession, requestId: "hidden", now: Date.now() },
          command: { type: "browse", roomId: privateHost.roomId, active: true } },
      }) as Output;
      check(!output.projection.views[guestSession] && output.reply?.result.type === "error", "shared private-room policy hides its view");
      check((await dispatch({ type: "get_room_invite", roomId: privateHost.roomId }, undefined, privateHost)).reply?.result.invitation?.state === "missing",
        "a private room without an invitation reports missing without generating one");
      check(await privateHost.invitationKey(bindingId, owner.userId) === undefined, "local reads do not create an invitation");
      const invitation = await dispatch({ type: "room_invite", roomId: privateHost.roomId }, undefined, privateHost);
      check(await privateHost.invitationKey(bindingId, owner.userId) === invitation.reply!.result.key, "local reads return the committed invitation");
      check(await privateHost.invitationKey(bindingId, crypto.randomUUID()).then(() => false, error => error.message === "forbidden"),
        "only the creator can read the local invitation");
      for (let index = 0; index < 2; index++) {
        const read = await dispatch({ type: "get_room_invite", roomId: privateHost.roomId }, undefined, privateHost);
        check(read.reply?.result.invitation?.state === "available" && read.reply.result.invitation.key === invitation.reply!.result.key,
          "repeated invitation reads preserve the committed key");
      }
      const guest = { ...owner, userId: crypto.randomUUID() };
      const guestEndpoints = { ...endpoints, [guestSession]: { member: guest, connected: true, canUsePeerTransport: true } };
      const granted = await privateHost.dispatch({ now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints: guestEndpoints,
        action: { type: "command", context: { connection, sessionId: guestSession, requestId: null, now: Date.now() },
          command: { type: "enter_room", roomId: privateHost.roomId, inviteKey: invitation.reply!.result.key } },
      }) as Output;
      check(granted.reply?.result.type === "done" && granted.projection.views[guestSession], "ordinary room entry commits its private grant");
      await privateHost.close();
      const reopened = await BrowserRoomHost.open(database, privatePolicy);
      await reopened.bind(bindingId);
      try {
        const restored = await reopened.dispatch({ now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints: guestEndpoints, action: { type: "sync" } }) as Output;
        check(restored.projection.views[guestSession], "private invitation grant survives runtime reopen");
        const read = await dispatch({ type: "get_room_invite", roomId: reopened.roomId }, undefined, reopened);
        check(read.reply?.result.invitation?.key === invitation.reply!.result.key, "IndexedDB reopen preserves the readable invitation");
        const privatePacket = (command: object): ConversationPacket => ({
          roomId: reopened.roomId, bindingId, sender: session, recipient: session, requestId: crypto.randomUUID(), command,
        });
        const saved = (await reopened.dispatchPeer(privatePacket({ type: "chat", text: "Before invitation reset", nonce: "invite-reset", attachments: [] }), Date.now())).replies;
        check(saved[0]?.record.type === "confirmed", "private room history is committed before invitation reset");
        const reset = await dispatch({ type: "room_invite", roomId: reopened.roomId }, undefined, reopened);
        check(reset.reply?.result.key && reset.reply.result.key !== invitation.reply!.result.key, "only an explicit reset changes the invitation");
        check(await reopened.invitationKey(bindingId, owner.userId) === reset.reply.result.key, "local reads reflect the committed replacement");
        const afterReset = (await reopened.dispatchPeer(privatePacket({ type: "history", before: null }), Date.now())).replies;
        check(afterReset.some(reply => "record" in reply && reply.record.type === "history_page" && reply.record.messages.some(message => message.text === "Before invitation reset")),
          "resetting an invitation preserves committed IndexedDB history");
        const grantedAgain = await reopened.dispatch({ now: Date.now(), bindingId, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints: guestEndpoints, action: { type: "sync" } }) as Output;
        check(grantedAgain.projection.views[guestSession], "resetting an invitation preserves an existing user's grant");
        const replacement = await BrowserRoomHost.openExisting(database, reopened.roomId);
        try {
          await replacement.bind(crypto.randomUUID());
          check(await reopened.invitationKey(bindingId, owner.userId).then(() => false, error => error.message === "stale_room_host"),
            "a superseded writer cannot read the invitation");
        } finally { await replacement.close(); }
      } finally { await reopened.close(); }
    } finally { await privateHost.close(); }
    const file: SentResult["message"]["attachments"][number] = { id: crypto.randomUUID(), name: "file.bin", size: 3, mediaType: "image/x-piik-test",
      sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };
    const [first, second] = await Promise.all([send("Original", "first", [file]), send("Second", "second")]);
    check(first.inserted && first.message.seq === 1 && second.message.seq === 2, "serialized room order");
    check(JSON.stringify(first.message.attachments) === JSON.stringify([file]), "description committed inside message");
    const offer = { type: "file_offer", roomId: host.roomId, messageSeq: 1, attachmentId: file.id, sha256: file.sha256, available: true };
    check((await dispatch(offer)).reply?.result.code === "forbidden", "the writer cannot offer another person?s original");
    check((await dispatch(offer, undefined, host, peerSession)).reply?.result.type === "done", "the uploader can offer its confirmed original");
    const missing = await dispatch({ type: "file_offer", roomId: host.roomId, messageSeq: 2, attachmentId: file.id, sha256: file.sha256, available: true });
    check(missing.reply?.result.code === "attachment_unavailable", "missing attachment aborts the shared turn");
    const retry = await send("Changed retry", "first", [{ ...file, sha256: "0".repeat(64) }]);
    check(!retry.inserted && JSON.stringify(retry.message) === JSON.stringify(first.message), "original confirmation");
    await host.close();
    host = await BrowserRoomHost.open(database, policy);
    await bindHost();
    check((await send("After reopen", "third")).message.seq === 3, "persisted sequence after reopen");

    let reactionNonce = 0, reactionTime = Date.now();
    const react = async (reaction: string, nonce = ++reactionNonce, signal?: AbortSignal, messageId = first.message.id) => {
      reactionTime += 801;
      return JSON.parse(JSON.stringify(await host.dispatchPeer(peerPacket({ type: "react", nonce, reaction,
        target: { type: "message", messageSeq: 1, messageId } }), reactionTime, signal).then(({ replies }) => replies)))[0].record;
    };
    const staleReaction = await react("wave", ++reactionNonce, undefined, crypto.randomUUID());
    check(staleReaction.type === "error" && staleReaction.code === "message_unavailable", "an obsolete reaction target cannot increment the replacement message");
    const firstReaction = await react("wave");
    check(firstReaction.type === "reaction" && firstReaction.event && firstReaction.snapshot.revision === 1
      && firstReaction.snapshot.counts.wave === 1, "confirmed reaction increments its aggregate");
    const repeatedReaction = await react("wave", reactionNonce);
    check(repeatedReaction.event === null && JSON.stringify(repeatedReaction.snapshot) === JSON.stringify(firstReaction.snapshot), "same nonce is idempotent and does not replay the event");
    const secondReaction = await react("wave");
    check(secondReaction.snapshot.revision === 2 && secondReaction.snapshot.counts.wave === 2, "another click adds one instead of toggling");
    const finalReaction = await react("poop");
    check(finalReaction.snapshot.revision === 3 && finalReaction.snapshot.counts.poop === 1 && finalReaction.snapshot.counts.wave === 2, "all shared props have independent counts");
    const reactionAbort = new AbortController(), originalPut = IDBObjectStore.prototype.put;
    let reactionWriteSucceeded = false;
    IDBObjectStore.prototype.put = function (...args) {
      const request = originalPut.apply(this, args);
      if (this.name === "messages") request.addEventListener("success", () => { reactionWriteSucceeded = true; reactionAbort.abort(); }, { once: true });
      return request;
    };
    try {
      const failure = await react("heart", ++reactionNonce, reactionAbort.signal);
      check(failure.type === "error" && failure.code === "AbortError", "aborted reaction write cannot confirm");
    }
    finally { IDBObjectStore.prototype.put = originalPut; }
    check(reactionWriteSucceeded, "reaction rollback occurs after a real IndexedDB put success");
    await host.close(); host = await BrowserRoomHost.open(database, policy); await bindHost();
    const recovered = (await host.dispatchPeer(peerPacket({ type: "history", before: null }), Date.now())).replies;
    const recoveredReaction = recovered.flatMap(reply => "record" in reply && reply.record.type === "history_page" ? reply.record.messages : [])
      .find(message => message.seq === 1)?.reactions;
    const savedReaction = { revision: finalReaction.snapshot.revision, counts: finalReaction.snapshot.counts };
    check(JSON.stringify(recoveredReaction) === JSON.stringify(savedReaction), "reopen restores committed counts and excludes the aborted reaction");

    const controller = new AbortController();
    const originalAdd = IDBObjectStore.prototype.add;
    // A duplicate primary key lets IndexedDB itself abort the transaction.
    IDBObjectStore.prototype.add = function (...args) {
      const request = originalAdd.apply(this, args);
      if (this.name === "messages") originalAdd.apply(this, args);
      return request;
    };
    try {
      const replies = (await host.dispatchPeer(peerPacket({ type: "chat", text: "Failed write", nonce: "cancelled", attachments: [] }), Date.now())).replies;
      check(replies.length === 1 && replies[0].record.type === "error" && replies[0].record.code === "storage_failed",
        "a database write failure returns the stable storage error without confirmation");
    } finally { IDBObjectStore.prototype.add = originalAdd; }
    let insertSucceeded = false;
    IDBObjectStore.prototype.add = function (...args) {
      const request = originalAdd.apply(this, args);
      if (this.name === "messages") request.addEventListener("success", () => { insertSucceeded = true; controller.abort(); }, { once: true });
      return request;
    };
    try {
      const replies = (await host.dispatchPeer(peerPacket({ type: "chat", text: "Cancelled", nonce: "cancelled", attachments: [] }), Date.now(), controller.signal)).replies;
      check(replies[0]?.record.type === "error" && replies[0].record.code === "AbortError", "abort returns a peer error, no confirmation");
    } finally { IDBObjectStore.prototype.add = originalAdd; }
    check(insertSucceeded && (await history()).messages.length === 3, "real add success then abort rolled back");
    check((await send("Retry cancelled", "cancelled")).message.seq === 4, "aborted transaction consumes no sequence");
    const receive = { type: "file_receive", roomId: host.roomId, messageSeq: 1, attachmentId: file.id, enabled: true };
    const missingFile = await dispatch({ ...receive, attachmentId: crypto.randomUUID() });
    check(missingFile.reply?.result.code === "attachment_unavailable", "a missing attachment cannot be requested");
    const waiting = await dispatch(receive);
    const plans = waiting.projection.views[session].files;
    check(waiting.reply?.result.type === "done" && plans.length === 1 && plans[0].messageSeq === 1
      && plans[0].attachment.id === file.id && plans[0].receiving && plans[0].sourceId === null && plans[0].upstream === null
      && (await history()).messages.length === 4, "runtime reopen keeps the request waiting without reviving its sender");
    for (let index = 0; index < 106; index++) await send(`Message ${index}`, `page-${index}`);
    const latest = await history(), older = await history(latest.messages[0].seq), empty = await history(0);
    check(latest.messages.length === 50 && latest.hasMore && latest.oldestSeq === 1, "shared latest page");
    check(older.messages.length === 50 && older.hasMore && older.messages[0].seq === 11 && older.messages.at(-1)!.seq === 60, "shared older page");
    const earliest = await history(older.messages[0].seq);
    check(earliest.messages.length === 10 && !earliest.hasMore && earliest.messages[0].seq === 1, "all older history remains reachable");
    check(empty.messages.length === 0 && !empty.hasMore && empty.oldestSeq === 1, "before zero empty page");
    await host.close();
    host = await BrowserRoomHost.open(database, policy);
    await bindHost();
    check(JSON.stringify(await history()) === JSON.stringify(latest), "history survives runtime/database reopen");
    check((await dispatch({ type: "browse", roomId: host.roomId, active: true })).projection.lastMessageSeq === 110,
      "reopened Browser host projects the latest committed IndexedDB sequence without reading history first");
    const original = await send("Changed again", "first", [{ ...file, sha256: "0".repeat(64) }]);
    check(!original.inserted && JSON.stringify(original.message) === JSON.stringify({ ...first.message, reactions: savedReaction }),
      "nonce survives reopen and the retry receipt includes the retained reactions");
    check((await dispatch({ type: "publish", publication: { id: crypto.randomUUID(), roomId: host.roomId,
      kind: "screen", source: { kind: "screen", name: null }, videoSettings: screenVideoSettings(QUALITY_PROFILES["720p30"]) } })).reply?.result.type === "done",
    "the source is published before checking restart cleanup");
    await host.close();
    host = await BrowserRoomHost.open(database, policy);
    await bindHost();
    const restored = await dispatch({ type: "browse", active: true, roomId: host.roomId });
    check(restored.projection.publications.length === 0, "restart restores policy/history, not capture");
    check((await storedPolicies(database)).length === 2, "persisted room policies enumerated");
    const publication = crypto.randomUUID();
    await dispatch({ type: "publish", publication: { id: publication, roomId: host.roomId,
      kind: "screen", source: { kind: "screen", name: null }, videoSettings: screenVideoSettings(QUALITY_PROFILES["720p30"]) } });
    await bindHost();
    check((await dispatch({ type: "browse", active: true, roomId: host.roomId })).projection.publications.length === 1,
      "same binding preserves live activity");
    const previousHost = host, previousBinding = bindingId;
    const lateClaim = await BrowserRoomHost.open(database, policy);
    const replacement = await BrowserRoomHost.open(database, policy);
    bindingId = crypto.randomUUID();
    await replacement.bind(bindingId);
    try {
      const output = await dispatch({ type: "update_room", roomId: replacement.roomId,
        name: "New binding policy", icon: "future-room_7", picture: png, access: "public", hidden: false }, undefined, replacement);
      check(output.reply?.result.type === "done" && output.projection.publications.length === 0,
        "new binding reloads policy without old activity");
      try { await lateClaim.bind(crypto.randomUUID()); throw new Error("late claim succeeded"); }
      catch (error) { check(error instanceof Error && error.message === "room_host_conflict", "late claim cannot replace new owner"); }
      try { await lateClaim.dispatch({ bindingId: previousBinding }); throw new Error("failed claim dispatched"); }
      catch (error) { check(error instanceof Error && error.message === "stale_room_host", "failed claim disables dispatch"); }
      const stale = await previousHost.dispatch({ now: Date.now(), bindingId: previousBinding, hostingMode: "lightweight", transitPolicy, channelOwnerId: owner.userId, hostSessionId: session, revision: ++revision, endpoints,
        action: { type: "command", context: { connection, sessionId: session, requestId: null, now: Date.now() },
          command: { type: "update_room", roomId: previousHost.roomId, name: "Stale policy", icon: "future-room_7", access: "public", hidden: false } },
      }) as Output;
      check(stale.reply?.result.type === "error" && stale.reply.result.code === "stale_room_host", "old owner cannot update policy");
      for (const command of [{ type: "chat", text: "Stale message", nonce: "stale", attachments: [] }, { type: "history", before: null },
        { type: "interaction_ready" }, { type: "react", nonce: 1, reaction: "wave", target: { type: "person", userId: owner.userId } }]) {
        const replies = (await previousHost.dispatchPeer(peerPacket(command, previousBinding), Date.now())).replies;
        check(replies[0]?.record.type === "error" && replies[0].record.code === "stale_room_host", "old owner cannot confirm history or an immediate result");
      }
      const saved = (await storedPolicies(database)).map(value => JSON.parse(value)).find(value => value.id === replacement.roomId);
      check(saved.name === "New binding policy", "stale policy did not overwrite current policy");
      host = replacement;
      check((await send("After owner transfer", "after-bind")).message.seq === 111, "stale message consumed no sequence");
    } finally { await previousHost.close(); await lateClaim.close(); if (host !== replacement) await replacement.close(); }
    await dispatch({ type: "browse", roomId: host.roomId, active: true });
    check((await host.broadcastRecipients(peerSession)).join() === session && (await host.broadcastRecipients(session)).length === 0,
      "shared audience includes the reading writer and excludes the addressed requester");
    const packet = peerPacket({ type: "chat", text: "Peer message", nonce: "peer-send", attachments: [] });
    const fileControl = { type: "cancel", key: { roomId: host.roomId, messageSeq: 1, attachmentId: crypto.randomUUID() }, requestId: crypto.randomUUID() };
    const frame = JSON.parse(decode_control(encode_control(JSON.stringify({ kind: "file", body: fileControl }))));
    check(frame.kind === "file" && JSON.stringify(frame.body) === JSON.stringify(fileControl), "Rust peer control framing preserves file controls");
    const replies = (await host.dispatchPeer(packet, Date.now())).replies;
    const confirmation = replies[0];
    check(replies.length === 1 && confirmation.record.type === "confirmed" && confirmation.record.message.seq === 112 && confirmation.record.inserted,
      "peer send confirms persisted room sequence");
    const receiptView = JSON.stringify({ channel: { rooms: [{ id: host.roomId, can: ["read"], available: true,
      delivery: { hostSessionId: session, bindingId } }] }, sessions: [{ id: session }] });
    const verifiedReply = (reply: object) => JSON.parse(verify_conversation(JSON.stringify(reply), peerSession, receiptView));
    const earlier = (await host.dispatchPeer(peerPacket({ type: "history", before: 3 }), Date.now())).replies;
    const mixedPage = verifiedReply(earlier[0]).record;
    check(mixedPage.type === "history_page" && mixedPage.messages.length === 2
      && mixedPage.messages[0].attachments[0]?.mediaType === file.mediaType && mixedPage.messages[1].text === "Second",
      "history preserves the unfamiliar original type and its neighboring message");
    check(JSON.stringify(verifiedReply(confirmation)) === JSON.stringify({ role: "record", ...confirmation }), "Rust verifies typed reply");
    try { await host.dispatchPeer({ ...packet, bindingId: crypto.randomUUID() }, Date.now()); throw new Error("stale binding accepted"); }
    catch (error) { check(String(error).includes("invalid_conversation_scope"), "stale request rejected before storage"); }
    const repeated = (await host.dispatchPeer(packet, Date.now())).replies;
    check(repeated.length === 1 && repeated[0].record.type === "confirmed" && !repeated[0].record.inserted && confirmation.record.type === "confirmed"
      && JSON.stringify(repeated[0].record.message) === JSON.stringify(confirmation.record.message), "peer retry reuses original confirmation");
    const page = (await host.dispatchPeer(peerPacket({ type: "history", before: null }), Date.now())).replies;
    check(page.length === 1 && page[0].record.type === "history_page" && page[0].record.messages.length === 50
      && page[0].record.messages.every(message => message.reactions) && page[0].record.hasMore, "history returns one bounded page with message reactions");
    const ready = JSON.parse(JSON.stringify((await host.dispatchPeer(peerPacket({ type: "interaction_ready" }), 1000)).replies));
    check(ready[0].record.type === "interaction_ready" && ready[0].record.serverTime === 1000 && ready[0].record.reactionIds.includes("wave"), "admitted participant initializes interaction time and reactions");
    const interactionPacket = peerPacket({ type: "react", nonce: ++reactionNonce, reaction: "wave", target: { type: "person", userId: owner.userId } });
    const interaction = JSON.parse(JSON.stringify((await host.dispatchPeer(interactionPacket, 2000)).replies));
    check(interaction[0].record.type === "reaction" && interaction[0].record.event.senderUserId === peerMember.userId
      && interaction[0].record.event.target.userId === owner.userId && interaction[0].record.event.occurredAt === 2000
      && interaction[0].requestId === interactionPacket.requestId, "immediate result retains authenticated actor, target, time and request identity");
    check(verifiedReply(interaction[0]).record.event.id === interaction[0].record.event.id, "Host retains the immediate result");
    const replayed = (await host.dispatchPeer(interactionPacket, 2001)).replies;
    check(replayed[0].record.type === "reaction" && replayed[0].record.event === null, "replayed person nonce cannot animate twice");
    const limited = (await host.dispatchPeer(peerPacket({ type: "react", nonce: ++reactionNonce, reaction: "wave", target: { type: "person", userId: owner.userId } }), 2001)).replies;
    check(limited[0].record.type === "error" && limited[0].record.code === "rate_limited", "Host applies existing 800ms interaction limit");
    const afterInteraction = (await host.dispatchPeer(peerPacket({ type: "history", before: null }), 3000)).replies;
    check(JSON.stringify(afterInteraction[0].record) === JSON.stringify(page[0].record), "immediate interaction does not add retained history");

    const snapshot = await host.snapshot(), rows: Extract<BackupHistoryRow, { id: string }>[] = [];
    const savedPolicy = snapshot.policy;
    try {
      await dispatch({ type: "update_room", roomId: host.roomId, name: "After snapshot", icon: "future-room_7", access: "public", hidden: false });
      await send("Newer than backup", "after-snapshot");
      await host.close();
      for await (const row of snapshot.rows) { if (!("id" in row)) throw Error("expected live message"); rows.push(row); }
      check(rows.length === 112 && rows[0].nonce === "first" && rows.at(-1)?.seq === 112,
        "snapshot streams all history beyond pagination, including retry nonces, after the runtime closes");
      check(JSON.stringify(rows[0].reactions) === JSON.stringify({ revision: finalReaction.snapshot.revision, counts: finalReaction.snapshot.counts })
        && rows[0].attachments[0].sha256 === file.sha256,
        "snapshot retains reactions and complete attachment descriptors");
      check(JSON.parse(savedPolicy).name === "New binding policy" && JSON.parse(savedPolicy).picture === png, "the snapshot retains policy, private picture and history before later writes");
    } finally { await snapshot.close(); }
    host = await BrowserRoomHost.open(database, policy); await bindHost();
    const beforeImport = await history();
    check(beforeImport.messages.at(-1)?.seq === 113 && (await host.summary()).name === "After snapshot", "snapshot did not roll back live data");

    const staleSnapshot = await host.snapshot(), currentSnapshot = await host.snapshot();
    try {
      try { await staleSnapshot.rows[Symbol.asyncIterator]().next(); throw new Error("superseded snapshot accepted"); }
      catch (error) { check(String(error).includes("stale_backup"), "replaced snapshot fails explicitly rather than returning empty history"); }
      await staleSnapshot.close();
      let count = 0;
      for await (const _row of currentSnapshot.rows) count++;
      check(count === 113, "old snapshot close cannot clear the successor slot");
    } finally { await staleSnapshot.close(); await currentSnapshot.close(); }

    const quoteStage = await BrowserRoomHost.stage(database, savedPolicy);
    try {
      const original = { ...rows[0], archivedAuthorName: "Original author", text: "x".repeat(159) + "🌱" };
      const forged = { seq: original.seq, userId: crypto.randomUUID(), archivedAuthorName: "Forged", text: "Forged", notify: true };
      await quoteStage.append(original);
      await quoteStage.append({ seq: rows[1].seq, retryKey: "deleted-original" });
      await quoteStage.append({ ...rows[2], reply: forged });
      await quoteStage.append({ ...rows[3], reply: { ...forged, seq: rows[1].seq } });
      const staged: BackupHistoryRow[] = [];
      for await (const row of quoteStage.rows) staged.push(row);
      for (const [offset, seq] of [[2, original.seq], [3, rows[1].seq]]) {
        const row = staged[offset];
        check("id" in row && row.reply?.seq === seq && row.reply.notify && !("text" in row.reply)
          && !("userId" in row.reply), "staging retains only the target reference and notification preference");
      }
    } finally { await quoteStage.close(); }

    const duplicates = await BrowserRoomHost.stage(database, savedPolicy);
    try {
      await duplicates.append(rows[0]);
      for (const duplicate of [{ ...rows[0], seq: 2, nonce: "different-nonce" }, { ...rows[0], seq: 2, id: crypto.randomUUID() }]) {
        try { await duplicates.append(duplicate); throw new Error("duplicate backup row accepted"); }
        catch (error) { check(error instanceof DOMException && error.name === "ConstraintError", "staging enforces message and nonce uniqueness in IndexedDB"); }
      }
    } finally { await duplicates.close(); }
    check(JSON.stringify(await history()) === JSON.stringify(beforeImport), "failed staging leaves current history untouched");

    // A different room's valid message ID causes a genuine final-copy failure.
    const originalHost = host;
    const otherPolicy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Independent history", icon: "future-room_7",
      creatorId: owner.userId, access: "public", hidden: false });
    let foreignId: string;
    host = await BrowserRoomHost.open(database, otherPolicy);
    try { await bindHost(); foreignId = (await send("Other room", "independent")).message.id; }
    finally { await host.close(); host = originalHost; }
    const conflicting = await BrowserRoomHost.stage(database, savedPolicy);
    try {
      for (const row of rows) await conflicting.append(row === rows[0] ? { ...row, id: foreignId! } : row);
      try { await conflicting.replace(); throw new Error("cross-room ID collision accepted"); }
      catch (error) { check(error instanceof DOMException && error.name === "ConstraintError", "actual destination unique constraint aborts the complete replacement"); }
    } finally { await conflicting.close(); }
    const failedPolicy = (await storedPolicies(database)).map(value => JSON.parse(value)).find(value => value.id === host.roomId);
    check(JSON.stringify(await history()) === JSON.stringify(beforeImport) && failedPolicy.name === "After snapshot",
      "replacement failure rolls back both old history and policy");

    const cancelledRestore = await BrowserRoomHost.stage(database, savedPolicy), restoreAbort = new AbortController();
    let restoreWriteSucceeded = false;
    try {
      for (const row of rows) await cancelledRestore.append(row);
      IDBObjectStore.prototype.add = function (...args) {
        const request = originalAdd.apply(this, args);
        if (this.name === "messages") request.addEventListener("success", () => { restoreWriteSucceeded = true; restoreAbort.abort(); }, { once: true });
        return request;
      };
      try { await cancelledRestore.replace(restoreAbort.signal); throw new Error("cancelled restore committed"); }
      catch (error) { check(error instanceof DOMException && error.name === "AbortError", "cancel after a real copied row aborts restoration"); }
      finally { IDBObjectStore.prototype.add = originalAdd; }
    } finally { await cancelledRestore.close(); }
    check(restoreWriteSucceeded && JSON.stringify(await history()) === JSON.stringify(beforeImport), "aborted copy preserves all original data and its writer");
    check((await send("Still current", "after-abort")).message.seq === 114, "failed restore preserves the current write binding");

    const staleRestore = await BrowserRoomHost.stage(database, savedPolicy);
    const priorWriter = host, successor = await BrowserRoomHost.open(database, policy), successorBinding = crypto.randomUUID();
    try {
      for (const row of rows) await staleRestore.append(row);
      await successor.bind(successorBinding);
      check(await priorWriter.snapshot().then(async snapshot => { await snapshot.close(); return false; }, error => error.message === "stale_room_host"),
        "a superseded writer cannot overwrite the restore slot with a snapshot");
      try { await staleRestore.replace(); throw new Error("staged restore replaced a new writer"); }
      catch (error) { check(String(error).includes("room_host_conflict"), "replace atomically checks the writer observed before staging"); }
      host = successor; bindingId = successorBinding; await bindHost();
      check((await send("New writer retained", "successor")).message.seq === 115,
        "stale restoration neither overwrites nor steals its successor's authority/history");
    } finally { await staleRestore.close(); await priorWriter.close(); if (host !== successor) await successor.close(); }

    const imported = await BrowserRoomHost.stage(database, savedPolicy);
    try { for (const row of rows) await imported.append(row); await imported.replace(); }
    finally { await imported.close(); }
    const oldWriter = await dispatch({ type: "update_room", roomId: host.roomId, name: "Old writer overwrite", icon: "future-room_7", access: "public", hidden: false });
    check(oldWriter.reply?.result.code === "stale_room_host", "successful restore fences a retained old writer");
    try { await host.bind(crypto.randomUUID()); throw new Error("old writer rebound after restore"); }
    catch (error) { check(String(error).includes("room_host_conflict"), "old writer cannot reacquire restored policy with its prior stored binding"); }
    await host.close(); host = await BrowserRoomHost.open(database, policy); bindingId = crypto.randomUUID(); await bindHost();
    check((await host.summary()).name === "New binding policy" && (await savedPolicyForHost()).picture === png && (await host.broadcastRecipients(crypto.randomUUID())).length === 0,
      "restore reopens stable policy with no previous live activity");
    check((await history()).messages.at(-1)?.seq === 112, "older restored history remains authoritative over the newer discarded sequence");
    check((await dispatch({ type: "browse", roomId: host.roomId, active: true })).projection.lastMessageSeq === 112,
      "restored Browser host seeds the restored history rather than the discarded newer sequence");
    const restoredRetry = await send("Changed retry", "first");
    check(!restoredRetry.inserted && restoredRetry.message.seq === 1 && restoredRetry.message.text === "Original", "restored retry nonce retains its original confirmation");
    check((await send("After restore", "after-restore")).message.seq === 113, "new writes continue the restored sequence floor");

    const tempId = crypto.randomUUID(), unboundId = crypto.randomUUID(), targetId = crypto.randomUUID();
    const localPolicy = (id: string) => JSON.stringify({ ...JSON.parse(savedPolicy), id });
    const unbound = await BrowserRoomHost.open(database, localPolicy(unboundId));
    const replacementStage = await BrowserRoomHost.stage(database, localPolicy(unboundId));
    try {
      await replacementStage.replace();
      check(await unbound.snapshot().then(async snapshot => { await snapshot.close(); return false; }, error => error.message === "stale_room_host"),
        "the previous unbound host cannot read the restored installation");
      check(await unbound.bind(crypto.randomUUID()).then(() => false, error => error.message === "room_host_conflict"),
        "the previous unbound host cannot claim the restored installation");
    } finally { await replacementStage.close(); await unbound.close(); }
    for (const call of [() => unbound.snapshot(), () => unbound.bind(crypto.randomUUID())]) {
      check(await call().then(() => false, error => error.message === "closed"),
        "a closed host rejects work without touching the retired runtime");
    }
    const installed = await BrowserRoomHost.stage(database, localPolicy(tempId));
    const copiedRow = { ...rows.find(row => "id" in row)!, id: crypto.randomUUID() };
    try {
      await installed.append(copiedRow);
      const before = await storedPolicies(database);
      for (const id of [host.roomId, unboundId]) {
        try { await installed.createRoom(localPolicy(id)); throw new Error("existing room accepted"); }
        catch (error) { check(String(error).includes("room_host_conflict"), "create rejects bound and unbound targets"); }
      }
      check(JSON.stringify(await storedPolicies(database)) === JSON.stringify(before), "conflicts preserve room policies");
      const cancelled = new AbortController();
      cancelled.abort();
      try { await installed.createRoom(localPolicy(targetId), cancelled.signal); throw new Error("aborted create committed"); }
      catch (error) { check(error instanceof DOMException && error.name === "AbortError", "create observes abort"); }
      check(JSON.stringify(await storedPolicies(database)) === JSON.stringify(before), "abort preserves the database");
      await installed.createRoom(localPolicy(targetId));
      const after = (await storedPolicies(database)).map(value => JSON.parse(value).id);
      check(!after.includes(tempId) && after.includes(targetId) && after.includes(unboundId), "only the formal room ID is installed");
      const installedHost = await BrowserRoomHost.open(database, localPolicy(targetId));
      try {
        const snapshot = await installedHost.snapshot();
        try {
          const copied = [];
          for await (const row of snapshot.rows) copied.push(row);
          check(JSON.stringify(copied) === JSON.stringify([copiedRow]), "staged rows use the formal scope");
        } finally { await snapshot.close(); }
      } finally { await installedHost.close(); }
    } finally { await installed.close(); }

    const previousSchema = `${database}-schema-3`;
    const schema3 = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(previousSchema, 3);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("rooms", { keyPath: "id" }).add({ id: host.roomId, policy: savedPolicy });
        const store = request.result.createObjectStore("messages", { keyPath: ["roomId", "seq"] });
        store.createIndex("send", ["roomId", "userId", "nonce"], { unique: true }); store.createIndex("id", "id", { unique: true });
        store.add({ ...rows[0], roomId: host.roomId });
      };
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    schema3.close();
    try {
      try { await BrowserRoomHost.open(previousSchema, savedPolicy); throw new Error("old counts schema accepted"); }
      catch (error) { check(String(error).includes("unsupported_storage_version"), "old private choices schema is rejected without migration"); }
    } finally { await new Promise<void>((resolve, reject) => { const request = indexedDB.deleteDatabase(previousSchema); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); }); }
    // Invalid input and retained checkpoints use the shared policy validator before writes.
    const legacyPolicy = await createRoomPolicy({ id: crypto.randomUUID(), name: "Old checkpoint", icon: "future-room_7",
      creatorId: owner.userId, access: "public", hidden: false });
    const legacyHost = await BrowserRoomHost.open(database, legacyPolicy);
    const legacyId = legacyHost.roomId;
    await legacyHost.close();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(database);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("rooms", "readwrite");
        tx.objectStore("rooms").put({ id: legacyId, policy });
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
      try {
        const switched = await BrowserRoomHost.openExisting(database, legacyId);
        await switched.close();
        throw new Error("damaged room switched identity");
      } catch (error) {
        check(String(error).includes("invalid_room_policy"), "the stored policy must match its room key");
      }
      const ids = await BrowserRoomHost.storedRoomIds(database);
      check(ids.includes(legacyId) && ids.includes(host.roomId), "discovery retains both physical keys");
      const found = await BrowserRoomHost.storedRoomIds(database, host.roomId);
      check(found.length === 1 && found[0] === host.roomId, "a room lookup only returns the requested key");
      const healthy = await BrowserRoomHost.openExisting(database, host.roomId);
      try { check((await healthy.summary()).id === host.roomId, "a healthy sibling reopens"); }
      finally { await healthy.close(); }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("rooms", "readwrite");
        tx.objectStore("rooms").delete(legacyId);
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
      try { await BrowserRoomHost.openExisting(database, legacyId); throw new Error("deleted room reopened"); }
      catch (error) { check(String(error).includes("room_not_found"), "a disappeared key stays deleted"); }
      check(!(await BrowserRoomHost.storedRoomIds(database)).includes(legacyId), "recovery creates no room");
      check((await BrowserRoomHost.storedRoomIds(database, legacyId)).length === 0, "a sibling cannot satisfy a missing key");

      for (const [field, value, expected] of [["icon", undefined, "invalid_request"], ["icon", png, "invalid_request"], ["voiceBitrate", 0, "invalid_room_policy"],
        ["relayCapacity", 0, "invalid_room_policy"], ["passwordHash", "invalid", "invalid_room_policy"],
        ["passwordHash", undefined, "invalid_request"], ["allowServiceRelay", undefined, "invalid_request"],
        ["inviteKey", "", "invalid_room_policy"]] as const) {
        const invalid = { ...JSON.parse(legacyPolicy), id: crypto.randomUUID(), [field]: value };
        const before = await storedPolicies(database);
        let opened: BrowserRoomHost | undefined, error: string | undefined;
        try { opened = await BrowserRoomHost.open(database, JSON.stringify(invalid)); }
        catch (cause) { error = String(cause); }
        finally { await opened?.close(); }
        check(JSON.stringify(await storedPolicies(database)) === JSON.stringify(before), `${field} is rejected before IndexedDB writes`);
        check(error === expected, `${field} reports its policy error`);
        const oldPolicy = JSON.stringify({ ...invalid, id: legacyId });
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction("rooms", "readwrite"), rooms = tx.objectStore("rooms"), request = rooms.get(legacyId);
          request.onsuccess = () => rooms.put({ ...request.result, id: legacyId, policy: oldPolicy });
          tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
        });
        error = undefined;
        try { opened = await BrowserRoomHost.open(database, legacyPolicy); }
        catch (cause) { error = String(cause); }
        finally { await opened?.close(); }
        check(error === expected, `saved ${field} reports its policy error`);
        check((await storedPolicies(database)).includes(oldPolicy), `invalid saved ${field} remains unchanged`);
      }

      const remove = async (roomId: string) => {
        const target = await BrowserRoomHost.openExisting(database, roomId);
        try {
          await target.bind(bindingId);
          const deleted = await dispatch({ type: "delete_room", roomId, deleteData: true }, undefined, target);
          check(deleted.reply?.result.type === "deleted", "the writer confirmed room deletion");
        } finally { await target.close(); }
      };
      const source = await BrowserRoomHost.openExisting(database, targetId);
      const interrupted = await source.snapshot().finally(() => source.close());
      try {
        await remove(JSON.parse(otherPolicy).id);
        const reader = interrupted.rows[Symbol.asyncIterator]();
        check((await reader.next()).value?.id === copiedRow.id, "deleting another room preserves the export");
        await remove(targetId);
        const count = await new Promise<number>((resolve, reject) => {
          const request = db.transaction("backup").objectStore("backup").count();
          request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
        });
        check(count === 0, "deleting the room removes the interrupted export without waiting for close");
        try { await reader.next(); throw new Error("deleted snapshot completed"); }
        catch (error) { check(String(error).includes("stale_backup"), "the interrupted reader detects deletion"); }
      } finally { await interrupted.close(); }
    } finally { db.close(); }
    await checkReplyStorage();
    const fileScope = { domainId: crypto.randomUUID(), userId: owner.userId };
    const fileStore = new FileStore(fileScope);
    try {
      const file = new File(["copy"], "copy.txt", { type: "application/octet-stream" });
      const attachment = { id: crypto.randomUUID(), name: file.name, size: file.size, mediaType: "application/octet-stream" as const, sha256: "a".repeat(64) };
      const roomId = host.roomId, otherRoom = crypto.randomUUID();
      for (const key of [{ roomId, messageSeq: 1 }, { roomId, messageSeq: 2 }, { roomId: otherRoom, messageSeq: 1 }]) {
        const fullKey = { ...key, attachmentId: attachment.id };
        const retained = await fileStore.retain({ key: fullKey, attachment, file }, { maxRetainedBytes: 1024, maxRetainedFiles: 10 });
        check(retained.file?.size === file.size, "attachment enters the browser cache");
        check(await fileStore.saveReceipt({ key: fullKey, sha256: attachment.sha256, receipt: crypto.randomUUID() }, () => true),
          "native save receipt enters the browser index");
      }
      const stale = { ...attachment, sha256: "b".repeat(64) };
      const previousTab = new FileStore(fileScope);
      const key = { roomId, messageSeq: 2, attachmentId: attachment.id };
      await previousTab.remove(key, stale, { forgetReceipt: true });
      await fileStore.clearRetained(roomId, 1, () => true);
      check((await fileStore.list([roomId])).map(entry => entry.key.messageSeq).join() === "2"
        && (await fileStore.receipts([roomId])).length === 2, "host cleanup preserves receipts and later cached bytes");
      await fileStore.removeMessages(roomId, seq => seq <= 1);
      const reopened = new FileStore(fileScope);
      check((await reopened.list([roomId])).map(entry => entry.key.messageSeq).join() === "2"
        && (await reopened.receipts([roomId])).map(entry => entry.key.messageSeq).join() === "2",
      "clear removes scoped cached bytes and saved-file receipts through the boundary");
      await previousTab.remove(key, attachment, { forgetReceipt: true });
      check(!(await reopened.list([roomId])).length && !(await reopened.receipts([roomId])).length,
        "retiring the matching attachment removes its file and receipt");
      check((await reopened.list([otherRoom])).length === 1 && (await reopened.receipts([otherRoom])).length === 1,
        "clear preserves independently cached attachments and receipts in other rooms");
    } finally {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase("piik.channel.files." + fileScope.domainId + "." + fileScope.userId);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
    }
    await checkImageHistoryBudget();
    await checkRestorePreservesExistingAuthority();
    await checkTransferStorage();
    let invalidations = 0;
    host.onInvalidated = () => { invalidations++; };
    await new Promise<void>((resolve, reject) => {
      const upgrade = indexedDB.open(database, db.version + 1);
      upgrade.onsuccess = () => { upgrade.result.close(); resolve(); }; upgrade.onerror = () => reject(upgrade.error);
    });
    check(invalidations === 1, "an upgrade immediately notifies the owner of the invalidated writer");
    for (const nonce of ["closed", "closed-again"]) {
      const replies = (await host.dispatchPeer(peerPacket({ type: "chat", text: "Closed", nonce, attachments: [] }), Date.now())).replies;
      check(replies[0]?.record.type === "error" && replies[0].record.code === "storage_failed", "closed DB aborts shared pending peer operation");
    }
    return { passed: true, actualWasm: true, actualIndexedDB: true, serializedOrder: true, originalConfirmation: true,
      reopen: true, abortAfterInsertSuccess: insertSucceeded, abortConfirmed: false, waitingForSenderAfterReopen: true, missingAttachmentRejected: true,
      latest: latest.messages.length, older: older.messages.length, beforeZero: true, versionChangeClearsPending: true,
      bindingWriteOwner: true, lateBindingClaim: true, sameBindingActivity: true, privateRoomProjection: true, privateInvitationGrant: true, restoredWithoutCapture: true,
      invitationReadOnly: true, invitationReopen: true, invitationExplicitResetKeepsGrantAndHistory: true,
      peerHistory: true, peerIdentity: true, immediateAdmission: true, immediateBindingFence: true, immediateNotHistory: true,
      retainedReactions: true, countedClicksAndNonceIdempotency: true, reactionAbortAfterPutSuccess: reactionWriteSucceeded,
      identityImage: true, identityPngFallback: true, identityAbortAfterPutSuccess: true, independentRoomPicture: true,
      previousSchemaPreserved: true,
      consistentPortableSnapshot: true, stagedAtomicRestore: true, backupUniqueIndexes: true, restoreRollbackAfterCopy: restoreWriteSucceeded,
      mentionReplyStorage: true, seededLatestSequence: true, concurrentFirstUse: true,
      imageHistoryByteBudget: true, imageHistoryPageSizes: [2, 2, 2, 1],
      restoredWriterFence: true, boundedBackupSlot: true, previousChoicesSchemaRejected: true,
      missingIconRejectedWithoutOverwrite: true, invalidPolicyRejectedBeforeWrite: true, invalidSavedPolicyPreserved: true,
      restorePreservesExistingAuthority: true,
      domainCredentialDatabaseProvided: false };
  } finally {
    await host.close();

    await new Promise<void>((resolve, reject) => { const request = indexedDB.deleteDatabase(database);
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  }
};
