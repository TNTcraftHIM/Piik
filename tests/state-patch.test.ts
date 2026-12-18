import { expect, it } from "vitest";
import { applyStatePatch } from "../src/client/channel/state-patch";

const apply = (document: unknown, patch: unknown) => applyStatePatch(structuredClone(document), patch);

it("applies the examples of RFC 6902 Appendix A", () => {
  expect(apply({ foo: "bar" }, [{ op: "add", path: "/baz", value: "qux" }])).toEqual({ baz: "qux", foo: "bar" });
  expect(apply({ foo: ["bar", "baz"] }, [{ op: "add", path: "/foo/1", value: "qux" }])).toEqual({ foo: ["bar", "qux", "baz"] });
  expect(apply({ baz: "qux", foo: "bar" }, [{ op: "remove", path: "/baz" }])).toEqual({ foo: "bar" });
  expect(apply({ foo: ["bar", "qux", "baz"] }, [{ op: "remove", path: "/foo/1" }])).toEqual({ foo: ["bar", "baz"] });
  expect(apply({ baz: "qux", foo: "bar" }, [{ op: "replace", path: "/baz", value: "boo" }])).toEqual({ baz: "boo", foo: "bar" });
  expect(apply({ foo: "bar" }, [{ op: "add", path: "/child", value: { grandchild: {} } }])).toEqual({ foo: "bar", child: { grandchild: {} } });
  expect(apply({ foo: "bar" }, [{ op: "add", path: "/baz", value: "qux", xyz: 123 }])).toEqual({ foo: "bar", baz: "qux" });
  expect(() => apply({ foo: "bar" }, [{ op: "add", path: "/baz/bat", value: "qux" }])).toThrow("missing_patch_target");
  expect(apply({ "/": 9, "~1": 10 }, [{ op: "replace", path: "/~01", value: 11 }])).toEqual({ "/": 9, "~1": 11 });
  expect(apply({ foo: ["bar"] }, [{ op: "add", path: "/foo/-", value: ["abc", "def"] }])).toEqual({ foo: ["bar", ["abc", "def"]] });
});

it("replaces the whole document at the empty path", () => {
  expect(apply({ old: true }, [{ op: "replace", path: "", value: { fresh: [1] } }])).toEqual({ fresh: [1] });
});

it("refuses what the server never sends and what has no target", () => {
  const document = { list: [1, 2] };
  for (const [patch, code] of [
    [{}, "invalid_patch"],
    [[{ op: "copy", from: "/list", path: "/again" }], "invalid_patch_operation"],
    [[{ op: "future", path: "/list" }], "invalid_patch_operation"],
    [[{ op: "add", path: "/missing" }], "invalid_patch"],
    [[{ op: "remove", path: "list" }], "invalid_patch_path"],
    [[{ op: "remove", path: "" }], "invalid_patch_path"],
    [[{ op: "remove", path: "/list/01" }], "invalid_patch_index"],
    [[{ op: "remove", path: "/list/-" }], "invalid_patch_index"],
    [[{ op: "replace", path: "/list/2", value: 3 }], "missing_patch_target"],
    [[{ op: "replace", path: "/absent", value: 3 }], "missing_patch_target"],
  ] as const) expect(() => apply(document, patch), JSON.stringify(patch)).toThrow(code);
});

it("keeps every member as data, so no path reaches a prototype", () => {
  for (const key of ["toString", "hasOwnProperty"]) expect(() => apply({}, [{ op: "replace", path: `/${key}`, value: 1 }])).toThrow("missing_patch_target");
  const result = apply({ member: {} }, [
    { op: "add", path: "/__proto__", value: { polluted: true } },
    { op: "add", path: "/member/constructor", value: { prototype: { polluted: true } } },
  ]) as Record<string, unknown>;
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  expect(JSON.parse(JSON.stringify(result))).toEqual(JSON.parse('{"member":{"constructor":{"prototype":{"polluted":true}}},"__proto__":{"polluted":true}}'));
  expect(apply(result, [{ op: "remove", path: "/__proto__" }])).toEqual({ member: { constructor: { prototype: { polluted: true } } } });
});
