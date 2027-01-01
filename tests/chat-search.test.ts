import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChatSearchResults } from "../src/client/channel/components/ChatSearchResults";
import type { ChannelMessage } from "../src/client/channel/protocol";
import { textSearch } from "../src/client/lib/text-search";
import { say } from "../src/client/ui/copy";

const message = (seq: number, text: string, files: string[] = []) => ({
  id: `m${seq}`, seq, userId: "ada", text, time: Date.UTC(2020, 0, 1), attachments: files.map(name => ({ id: name, name, size: 1, type: "text/plain" })),
}) as unknown as ChannelMessage;

const show = (query: string, messages: ChannelMessage[], hasEarlier = false) => renderToStaticMarkup(createElement(ChatSearchResults, {
  query, messages, users: new Map(), today: new Date(Date.UTC(2020, 0, 1)), timeZone: "UTC", hasEarlier, loading: false, available: true, error: null,
  onEarlier: vi.fn(), onOpen: vi.fn(), onKeyDown: vi.fn(),
}));
const lines = (html: string) => [...html.matchAll(/c3-chat-result-line">(.*?)<\/span>/gs)].map(match => match[1]);

test("a search reads its words as they are, in either case and Unicode form", () => {
  expect(textSearch("a.b")("axb")).toBeNull();
  expect(textSearch("(C++)")("see (c++)")).toMatchObject({ start: 4, end: 9 });
  expect(textSearch("Cafe\u0301")("at the CAF\u00c9")).toMatchObject({ start: 7, end: 11 });
});

test("results show the line that matches, the newest first, and a file by its name", () => {
  const html = show("poster", [
    message(1, "first line\nthe Poster is up\nlast line"),
    message(2, "nothing here"),
    message(3, "", ["friday poster.png"]),
    message(4, `${"long ".repeat(20)}poster`),
  ]);
  const [newest, file, oldest] = lines(html);
  expect(newest).toBe("…ong long long long long <mark>poster</mark>");
  expect(file).toBe("friday <mark>poster</mark>.png");
  expect(oldest).toBe("the <mark>Poster</mark> is up");
  expect(lines(html)).toHaveLength(3);
});

test("the search says how many messages it read and offers the ones before them only while there are any", () => {
  const rows = [message(1, "hello")];
  expect(show("poster", rows)).toContain(say("conversation.searched", { count: "1" }));
  expect(show("poster", rows)).not.toContain("<button");
  expect(show("poster", rows, true)).toContain(say("conversation.searchEarlier"));
});

test.each(["😀", "q\u0307", "👩‍🚀", "👍🏽", "🇨🇳"])("an excerpt never starts inside %s", cluster => {
  const tail = "x".repeat(23);
  const [line] = lines(show("cafe\u0301", [message(1, "abc" + cluster + tail + "CAFÉ")]));
  expect(line).toBe("…" + tail + "<mark>CAFÉ</mark>");
});
