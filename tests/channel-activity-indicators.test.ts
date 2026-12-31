import { afterEach, expect, test, vi } from "vitest";
import * as measurements from "../src/client/lib/use-element-size";
import { mountReactDOM } from "./fixtures/react-dom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelActivityIndicators, ChannelUser } from "../src/client/channel/components/ChannelUser";
import { ChannelCouch } from "../src/client/channel/components/ChannelCouch";
import { ReactionPalette } from "../src/client/channel/components/ReactionPalette";
import { Glyph, type GlyphName } from "../src/client/ui/icons";
import { say, setCopy, type Lang } from "../src/client/ui/copy";

type Activity = Parameters<typeof ChannelActivityIndicators>[0];
const render = (activity: Activity) => renderToStaticMarkup(createElement(ChannelActivityIndicators, activity));
const glyph = (name: GlyphName, size = 14, className?: string) => renderToStaticMarkup(createElement(Glyph, { name, size, className }));
afterEach(() => setCopy({ lang: "en" }));

test("a room shrinking between sidebar layouts keeps usable seats and a valid couch", () => {
  const width = vi.spyOn(measurements, "useElementWidth").mockReturnValueOnce([() => {}, 12]);
  try {
    const html = renderToStaticMarkup(createElement(ChannelCouch, {
      people: [{ userId: "a", name: "A" }, { userId: "b", name: "B" }], selfUserId: "a", session: null,
    }));
    expect(html).not.toMatch(/<rect [^>]*width="-/);
    expect(Number(html.match(/--c3-couch-seat:([\d.-]+)px/)?.[1])).toBeGreaterThan(0);
  } finally {
    width.mockRestore();
  }
});

function activityButtonGlyphs(html: string, label: string) {
  const tooltipIds = [...html.matchAll(/<[^>]+ role="tooltip"[^>]*>/g)]
    .map(([tooltip]) => tooltip.match(/ id="([^"]+)"/)?.[1]);
  const buttons = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].filter(([, attributes]) => {
    const id = attributes.match(/ aria-controls="([^"]+)"/)?.[1];
    return id !== undefined && tooltipIds.includes(id);
  });
  expect(buttons).toHaveLength(1);
  const [, attributes, content] = buttons[0];
  expect(attributes.match(/ aria-label="([^"]+)"/)?.[1]).toBe(label);
  expect(attributes).toContain('aria-expanded="false"');
  expect(attributes).not.toMatch(/\bdisabled\b| tabindex="-/);
  return content.match(/<svg\b.*?<\/svg>/gs) ?? [];
}

test("idle people have no activity badge or empty group", () => {
  expect(render({ sharing: false, sendingFiles: false, receivingFiles: false })).toBe("");
});

test.each([
  { sendingFiles: true, receivingFiles: false, label: "Sending files", icon: "fileUp" as const },
  { sendingFiles: false, receivingFiles: true, label: "Receiving files", icon: "fileDown" as const },
  { sendingFiles: true, receivingFiles: true, label: "Sending and receiving files", icon: "fileTransfer" as const },
])("file activity identifies $label with one direction-qualified document glyph", ({ label, icon, ...activity }) => {
  setCopy({ lang: "en" });
  const html = render(activity);
  expect(activityButtonGlyphs(html, label)).toEqual([glyph(icon)]);
});

test.each([
  { microphone: true, deafened: false, label: "Joined voice; Microphone on", icon: "microphone" as const },
  { microphone: false, deafened: false, label: "Joined voice; Microphone off", icon: "microphoneOff" as const },
  { microphone: true, deafened: true, label: "Joined voice; Microphone on; Listening paused", icon: "headphonesOff" as const },
  { microphone: false, deafened: true, label: "Joined voice; Microphone off; Listening paused", icon: "headphonesOff" as const },
])("voice badge states $label without claiming speech or changing local listening", ({ microphone, deafened, label, icon }) => {
  setCopy({ lang: "en" });
  const html = render({ voice: { microphone, deafened } });
  expect(activityButtonGlyphs(html, label)).toEqual([glyph(icon)]);
  expect(html).not.toContain("Speaking");
  expect(html).not.toContain("--voice-level");
});

test("an offline person's row retains simultaneous activities and local playback while the picture connects", () => {
  setCopy({ lang: "en" });
  const person = {
    id: "friend", name: "A friend", self: false, owner: false, online: false,
    roomActivity: { voice: { microphone: false }, sharing: true, viewing: "preparing" as const, sendingFiles: true, receivingFiles: true },
    voicePlayback: { voicePlaybackByUser: new Map([["friend", { volume: 0.6, muted: true }]]), setVoiceVolume() {}, setVoiceMuted() {} },
  };
  const html = renderToStaticMarkup(createElement(ChannelUser, person));
  expect(html).toContain('class="c3-user is-offline"');
  const label = "Joined voice; Microphone off; Sharing; Sending and receiving files; Waiting for video";
  expect(activityButtonGlyphs(html, label)).toEqual([
    glyph("microphoneOff"), glyph("cast"), glyph("fileTransfer"), glyph("eye"), glyph("loader", 10, "lr-spin"),
  ]);
  expect(html).toContain('data-viewing="preparing"');
  expect(html).not.toContain("Video received");
  expect(html).not.toContain("Watching;");
  expect(html).toContain('aria-pressed="false"');
  expect(html).toContain('aria-valuetext="60%"');
  expect(renderToStaticMarkup(createElement(ChannelUser, { ...person, self: true }))).not.toContain('type="range"');
});

test("an open couch card follows its recipient offline and back without bypassing the sender's readiness", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const onSend = vi.fn();
  const renderCard = (online: boolean, canSend = true) => act(() => {
    root.render(createElement(ReactionPalette, {
      person: { userId: "friend", name: "Bo", online }, self: false,
      reactionIds: ["heart", "tomato"], canSend, onSend, onPreviewAvatar() {},
    }));
  });
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  const reactions = () => buttons().filter(button => button.getAttribute("class")?.includes("lr-reaction-option"));
  try {
    await renderCard(true);
    const quick = reactions()[0]!;
    await renderCard(false);
    expect(reactions()[0]).toBe(quick);
    await act(async () => { dispatch("click", quick); });
    expect(onSend).not.toHaveBeenCalled();
    expect(container.textContent).toContain(say("channel.people.offline"));
    const more = buttons().find(button => button.getAttribute("aria-label") === say("interaction.moreReactions"))!;
    await act(async () => { dispatch("click", more); });
    expect(reactions()).toHaveLength(2);
    for (const button of reactions()) {
      expect(button.getAttribute("aria-disabled")).toBe("true");
      await act(async () => { dispatch("click", button); });
    }
    await renderCard(true, false);
    await act(async () => { dispatch("click", reactions()[0]); });
    expect(onSend).not.toHaveBeenCalled();
    await renderCard(true);
    expect(container.textContent).not.toContain(say("channel.people.offline"));
    await act(async () => { dispatch("click", reactions()[0]); });
    expect(onSend).toHaveBeenCalledExactlyOnceWith("heart");
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("a seated person whose voice is heard carries mute and its slider on their card", () => {
  setCopy({ lang: "en" });
  const voicePlayback = { voicePlaybackByUser: new Map([["friend", { volume: 0.6, muted: true }]]), setVoiceVolume() {}, setVoiceMuted() {} };
  const card = (userId: string, playback?: typeof voicePlayback, online?: boolean) => renderToStaticMarkup(createElement(ReactionPalette, {
    person: { userId, name: "Bo", online }, self: userId === "self", voicePlayback: playback,
    reactionIds: [], canSend: false, onSend() {}, onPreviewAvatar() {},
  }));
  const heard = card("friend", voicePlayback);
  expect(heard).toContain(`aria-label="${say("voice.personVolume")}"`);
  expect(heard).toContain('aria-valuetext="60%"');
  expect(heard).toContain('aria-pressed="false"');
  const offline = card("friend", voicePlayback, false);
  expect(offline).toContain("c3-user is-offline");
  expect(offline).toContain('aria-valuetext="60%"');
  expect(card("friend")).not.toContain('type="range"');
  expect(card("self", voicePlayback)).not.toContain('type="range"');
});

test("a seat says that this viewer has paused listening to a person, only while their voice reaches them", () => {
  setCopy({ lang: "en" });
  const controls = { voicePlaybackByUser: new Map([["friend", { volume: 1, muted: true }]]), setVoiceVolume() {}, setVoiceMuted() {} };
  const couch = (users: string[]) => renderToStaticMarkup(createElement(ChannelCouch, {
    people: [{ userId: "friend", name: "Bo", voice: { microphone: true, deafened: false } }],
    selfUserId: "self", session: null, listening: { users: new Set(users), controls },
  }));
  expect(couch(["friend"])).toContain('aria-description="Joined voice; Microphone on; You paused listening to this person"');
  expect(couch([])).toContain('aria-description="Joined voice; Microphone on"');
});

test.each([
  ["zh", "正在发送文件", "正在接收文件", "正在发送和接收文件"],
  ["zh-Hant", "正在傳送檔案", "正在接收檔案", "正在傳送和接收檔案"],
  ["ja", "ファイルを送信中", "ファイルを受信中", "ファイルを送受信中"],
  ["ko", "파일 전송 중", "파일 수신 중", "파일 송수신 중"],
] as [Lang, string, string, string][])("file activity labels follow the %s locale", (lang, sending, receiving, both) => {
  setCopy({ lang });
  expect(render({ sendingFiles: true })).toContain(`aria-label="${sending}"`);
  expect(render({ receivingFiles: true })).toContain(`aria-label="${receiving}"`);
  expect(render({ sendingFiles: true, receivingFiles: true })).toContain(`aria-label="${both}"`);
});

test.each([
  { collaboration: false, sharing: true, sendingFiles: true, emblem: "cast", size: 14, additional: true },
  { collaboration: false, sharing: false, sendingFiles: true, emblem: "fileTransfer", size: 14, additional: true },
  { collaboration: false, sharing: false, sendingFiles: false, emblem: "loader", size: 14, additional: false },
  { collaboration: true, sharing: true, sendingFiles: true, emblem: "mouse", size: 15, additional: true },
] as const)("compact couch wears $emblem while describing every activity from one control", ({
  collaboration, sharing, sendingFiles, emblem, size, additional,
}) => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(ChannelCouch, {
    people: [{ userId: "owned-person", name: "A friend", voice: { microphone: true, deafened: true, level: 0.5 },
      controlling: collaboration, sharing, viewing: "preparing", sendingFiles, receivingFiles: sendingFiles }],
    selfUserId: "owned-person", session: null, compact: true,
  }));
  expect(html).toContain('class="lr-person-headset"');
  expect(html).toContain('data-voice="" data-deafened="true" data-microphone="true"');
  expect(html.match(/<button\b/g)).toHaveLength(1);
  expect(html).toContain(`aria-label="${say("interaction.express")}"`);
  expect(html).toContain("--voice-level:");
  const description = ["Joined voice", "Microphone on", "Listening paused",
    ...(collaboration ? ["Participating in remote control"] : []),
    ...(sharing ? ["Sharing"] : []), ...(sendingFiles ? ["Sending and receiving files"] : []), "Waiting for video"];
  expect(html).toContain(`aria-description="${description.join("; ")}"`);
  expect(html).not.toContain("c3-couch-activity");
  expect(html).toContain('data-emblem=""');
  expect(html.match(/class="lr-person-emblem".*?(<svg\b.*?<\/svg>)/s)?.[1]).toBe(glyph(emblem, size, emblem === "loader" ? "lr-spin" : undefined));
  expect(html.includes(glyph("plus", 10))).toBe(additional);
});

test.each([["active", "eye"], ["failed", "alert"], ["joined", "eye"]] as const)(
  "the couch keeps the %s viewing emblem still", (viewing, emblem) => {
    const html = renderToStaticMarkup(createElement(ChannelCouch, {
      people: [{ userId: "friend", name: "Bo", viewing }], selfUserId: null, session: null,
    }));
    expect(html).toContain(glyph(emblem));
    expect(html).not.toContain("lr-spin");
  });

test.each([
  { viewing: "active", sharing: false, primary: "eye", secondary: true, label: "Video received" },
  { viewing: "failed", sharing: true, primary: "cast", secondary: true, label: "Sharing" },
  { viewing: "failed", sharing: false, primary: "alert", secondary: false, label: "" },
] as const)("the seat and member row identify the unavailable share beside $primary", ({ viewing, sharing, primary, secondary, label }) => {
  setCopy({ lang: "en" });
  const picture = { name: "River", title: "Kitchen" };
  const activity = { viewing, sharing, failedPictures: [picture] };
  const description = [label, say("screen.namedPictureFailed", picture)].filter(Boolean).join("; ");
  const couch = renderToStaticMarkup(createElement(ChannelCouch, {
    people: [{ userId: "friend", name: "Bo", ...activity }], selfUserId: null, session: null,
  }));
  expect(couch).toContain(`aria-description="${description}"`);
  expect(couch).toContain(glyph(primary));
  expect(couch.includes(glyph("alert", 12))).toBe(secondary);
  expect(couch).not.toContain(glyph("plus", 10));
  const row = render(activity);
  expect(row).toContain(`aria-label="${description}"`);
  expect(row.match(/data-viewing="failed"/g)).toHaveLength(1);
});
