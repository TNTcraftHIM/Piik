import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { ServiceTransit } from "../src/client/channel/components/ChannelRoomControls";
import { roomSchema, type ChannelRoom } from "../src/client/channel/protocol";
import { requiredForwarding } from "../src/client/channel/presentation";
import { say, setCopy } from "../src/client/ui/copy";

afterEach(() => setCopy({ lang: "en" }));
test("a projected service relay names required traffic without exposing the routing policy", () => {
  const relay = roomSchema.shape.serviceRelay;
  const status = { enabled: true, available: false };
  expect(relay.safeParse(undefined).success).toBe(true);
  expect(relay.safeParse(status).success).toBe(false);
  expect(relay.safeParse({ ...status, required: ["not a name"] }).success).toBe(false);
});

test.each(["zh", "zh-Hant", "en", "ja", "ko"] as const)("service permission reflects the manager's confirmed preference (%s)", lang => {
  setCopy({ lang });
  const room = { id: "room", available: true, can: ["read", "manage", "moderate", "remove"] } as ChannelRoom;
  const render = (overrides: Partial<ChannelRoom>) => renderToStaticMarkup(createElement(ServiceTransit, {
    room: { ...room, ...overrides }, disabled: false, onChange() {},
  }));
  expect(render({})).toBe("");
  const standby = { enabled: true, available: false, required: [] };
  expect(render({ serviceRelay: standby, can: ["read"] })).toBe("");
  expect(render({ serviceRelay: standby })).toContain('type="checkbox" checked=""');
  expect(render({ serviceRelay: standby })).toContain('role="status"');
  const off = { ...standby, enabled: false };
  const noService = render({ serviceRelay: off });
  expect(noService).toContain('<input type="checkbox" disabled=""/>');
  expect(noService).toContain(say("room.transit.unavailable"));
  expect(noService).not.toContain(say("room.transit.note"));
  expect(render({ serviceRelay: standby })).not.toContain('disabled=""');
  const available = render({ serviceRelay: { ...off, available: true } });
  expect(available).toContain('<input type="checkbox"/>');
  expect(available).not.toContain('role="status"');
  const serviceRelay = roomSchema.shape.serviceRelay.parse({ ...standby, required: ["whiteboard", "files"] });
  expect(requiredForwarding({ ...room, serviceRelay }, lang, say)).toBe(say("room.transit.files"));
  expect(render({ serviceRelay })).toContain(say("room.transit.files"));
});
