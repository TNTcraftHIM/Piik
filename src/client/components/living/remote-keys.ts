import type { RemoteInputState } from "../../remote-control/protocol";
import { isCopyKey, joinItems, useCopy } from "../../ui/copy";

export type RemoteKey = readonly [label: string, code: string, shifted?: string];
const letters = (row: string): RemoteKey[] => [...row].map(letter => [letter, `Key${letter}`]);
const functions = (start: number): RemoteKey[] => Array.from({ length: 6 }, (_, i) => [`F${start + i}`, `F${start + i}`]);
export const KEY_ROWS = {
  letters: [letters("QWERTYUIOP"), letters("ASDFGHJKL"), letters("ZXCVBNM")],
  symbols: [
    [..."1234567890"].map((digit, i): RemoteKey => [digit, `Digit${digit}`, "!@#$%^&*()"[i]]),
    [["`", "Backquote", "~"], ["-", "Minus", "_"], ["=", "Equal", "+"], ["[", "BracketLeft", "{"], ["]", "BracketRight", "}"], ["\\", "Backslash", "|"]],
    [[";", "Semicolon", ":"], ["'", "Quote", '"'], [",", "Comma", "<"], [".", "Period", ">"], ["/", "Slash", "?"]],
  ],
  functions: [functions(1), functions(7), [["Caps", "CapsLock"], ["PrtSc", "PrintScreen"], ["ScrLk", "ScrollLock"], ["NumLk", "NumLock"]]],
} satisfies Record<string, RemoteKey[][]>;
export const NAVIGATION_KEYS: RemoteKey[] = [["Esc", "Escape"], ["Tab", "Tab"]];
export const ENTRY_KEYS: RemoteKey[] = [["␣", "Space"], ["↵", "Enter"], ["⌫", "Backspace"]];
const EDITING_KEYS: RemoteKey[] = [["Ins", "Insert"], ["Home", "Home"], ["PgUp", "PageUp"], ["Del", "Delete"], ["End", "End"], ["PgDn", "PageDown"]];
export const ARROW_KEYS: RemoteKey[] = [["↑", "ArrowUp"], ["←", "ArrowLeft"], ["↓", "ArrowDown"], ["→", "ArrowRight"]];

/** The keys the sharing computer has, under the names printed on them. */
export function useRemoteKeys(platform: RemoteInputState["platform"]) {
  const { lang, t } = useCopy();
  const mac = platform === "darwin";
  const modifiers: RemoteKey[] = [["Ctrl", "ControlLeft"],
    [mac ? "Cmd" : platform === "windows" ? "Win" : "Super", "MetaLeft"], [mac ? "Opt" : "Alt", "AltLeft"], ["⇧", "ShiftLeft"]];
  const rows = { ...KEY_ROWS, functions: mac ? KEY_ROWS.functions.slice(0, 2) : KEY_ROWS.functions };
  const editing = EDITING_KEYS.filter(([, code]) => !mac || code !== "Insert");
  // Keep the printed key in its spoken name. Symbols such as ↑ already have a localized name.
  const named = (caption: string, meaning: string) =>
    meaning.includes(caption) ? meaning : joinItems(lang, [caption, meaning]);
  const keyName = (caption: string, code: string) => {
    const name = `remote.key.${code}`;
    const meaning = code === "MetaLeft" ? t(mac ? "remote.key.Command" : platform === "windows" ? "remote.key.Windows" : "remote.key.Super")
      : mac && code === "AltLeft" ? "Option" : isCopyKey(name) ? t(name) : caption;
    return /[a-z]/i.test(caption) ? named(caption, meaning) : meaning;
  };
  return { modifiers, rows, editing, named, keyName };
}
