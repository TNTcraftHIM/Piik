/** RFC 6902 JSON Patch for a channel state the server diffed against the one it last sent on this socket.
 *  A patch carries only `add`, `remove` and `replace`, the operations the server sends, and any other is refused;
 *  `copy` is also the one operation that can multiply a state's size.
 *  Members are reached through own properties and created as `JSON.parse` creates them, so no path touches a
 *  prototype. Any failure throws, and the caller reconnects for a complete Welcome. */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Container = Json[] | { [key: string]: Json };

const isContainer = (value: unknown): value is Container => value !== null && typeof value === "object";

/** RFC 6901: `~1` is `/` and `~0` is `~`, decoded in that order. */
function pointer(path: unknown): string[] {
  if (typeof path !== "string" || path !== "" && !path.startsWith("/")) throw new Error("invalid_patch_path");
  return path === "" ? [] : path.slice(1).split("/").map(token => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** `-` names the slot after the last element, which only `add` may use. */
function position(array: Json[], key: string, adding = false): number {
  if (adding && key === "-") return array.length;
  if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error("invalid_patch_index");
  const at = Number(key);
  if (at > array.length - (adding ? 0 : 1)) throw new Error("missing_patch_target");
  return at;
}

/** The container of the last token. */
function holder(document: Json, tokens: readonly string[]): Container {
  let node = document;
  for (const key of tokens.slice(0, -1)) {
    if (Array.isArray(node)) node = node[position(node, key)];
    else if (isContainer(node) && Object.hasOwn(node, key)) node = node[key];
    else throw new Error("missing_patch_target");
  }
  if (!isContainer(node)) throw new Error("missing_patch_target");
  return node;
}

function remove(document: Json, tokens: readonly string[]): void {
  if (!tokens.length) throw new Error("invalid_patch_path");
  const parent = holder(document, tokens), key = tokens.at(-1)!;
  if (Array.isArray(parent)) parent.splice(position(parent, key), 1);
  else if (Object.hasOwn(parent, key)) delete parent[key];
  else throw new Error("missing_patch_target");
}

function add(document: Json, tokens: readonly string[], value: Json): Json {
  if (!tokens.length) return value;
  const parent = holder(document, tokens), key = tokens.at(-1)!;
  if (Array.isArray(parent)) parent.splice(position(parent, key, true), 0, value);
  else Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
  return document;
}

function replace(document: Json, tokens: readonly string[], value: Json): Json {
  if (!tokens.length) return value;
  const parent = holder(document, tokens), key = tokens.at(-1)!;
  if (Array.isArray(parent)) parent[position(parent, key)] = value;
  else if (Object.hasOwn(parent, key)) parent[key] = value;
  else throw new Error("missing_patch_target");
  return document;
}

/** Applies `patch` to `document` in place and returns the result, which is a new value when the root is replaced. */
export function applyStatePatch(document: unknown, patch: unknown): unknown {
  if (!Array.isArray(patch)) throw new Error("invalid_patch");
  let result = document as Json;
  for (const operation of patch as unknown[]) {
    if (!isContainer(operation) || Array.isArray(operation)) throw new Error("invalid_patch");
    const tokens = pointer(operation.path);
    const value = () => {
      if (!Object.hasOwn(operation, "value")) throw new Error("invalid_patch");
      return operation.value;
    };
    switch (operation.op) {
      case "add": result = add(result, tokens, value()); break;
      case "remove": remove(result, tokens); break;
      case "replace": result = replace(result, tokens, value()); break;
      default: throw new Error("invalid_patch_operation");
    }
  }
  return result;
}
