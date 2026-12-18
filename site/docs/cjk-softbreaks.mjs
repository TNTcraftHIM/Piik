// Collapses CommonMark soft breaks between CJK text or around fullwidth CJK
// punctuation so wrapped Markdown paragraphs do not render unintended spaces in
// HTML, while keeping spaces beside embedded Latin words, inline code, and `·`.

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/u;
const CJK_PUNCT_RE = /(?=\p{Punctuation})[\u3001-\u303f\uff01-\uff60]/u;
const CURLY_QUOTE_RE = /[\u2018\u2019\u201c\u201d]/u;
const INLINE_WRAPPER_TOKENS = new Set([
  "strong_open",
  "strong_close",
  "em_open",
  "em_close",
  "s_open",
  "s_close",
  "link_open",
  "link_close",
]);

function adjacentChar(tokens, index, step) {
  for (let cursor = index + step; cursor >= 0 && cursor < tokens.length; cursor += step) {
    const token = tokens[cursor];
    if (token.type === "softbreak" || token.type === "hardbreak") return "";
    if (INLINE_WRAPPER_TOKENS.has(token.type)) continue;
    if (token.type === "text" || token.type === "code_inline") {
      if (!token.content) continue;
      return step < 0 ? token.content.slice(-1) : token.content[0];
    }
    return "";
  }
  return "";
}

function shouldCollapseCjkSoftbreak(prev, next) {
  if (!prev || !next) return false;
  // Korean word boundaries and the guide's middle-dot separators need a space.
  if (/[\p{Script=Hangul}·]/u.test(prev + next)) return false;
  if (CJK_PUNCT_RE.test(prev) || CJK_PUNCT_RE.test(next)) return true;
  if (CJK_CHAR_RE.test(prev) && CJK_CHAR_RE.test(next)) return true;
  return (CURLY_QUOTE_RE.test(prev) && CJK_CHAR_RE.test(next)) ||
    (CURLY_QUOTE_RE.test(next) && CJK_CHAR_RE.test(prev));
}

/** Registers the markdown-it core rule that collapses CJK-adjacent soft breaks. */
export function collapseCjkSoftbreaks(md) {
  md.core.ruler.after("inline", "piik-cjk-softbreaks", state => {
    for (const block of state.tokens) {
      if (block.type !== "inline" || !block.children) continue;
      const children = block.children;
      for (let index = 0; index < children.length; index += 1) {
        const token = children[index];
        if (token.type !== "softbreak") continue;
        const prev = adjacentChar(children, index, -1);
        const next = adjacentChar(children, index, 1);
        if (!shouldCollapseCjkSoftbreak(prev, next)) continue;
        token.type = "text";
        token.content = "";
      }
    }
  });
}
