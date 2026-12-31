import { memberName } from "../member-name";
import { createElement, Fragment, useMemo, type ReactNode } from "react";
import MarkdownIt, { type Token } from "markdown-it";
import type { ChannelMessage, ChannelUserSummary } from "../protocol";
import { ChannelAction } from "./ChannelAction";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { useCopy } from "../../ui/copy";
import { isExternalLink } from "../../lib/external-link";
import "./channel-message-content.css";

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true, typographer: false })
  .disable(["image", "table", "heading", "lheading", "hr"]);
const tags = new Set(["p", "em", "strong", "s", "ul", "ol", "li", "blockquote"]);

function CodeBlock({ text }: { text: string }) {
  const { t } = useCopy(), clipboard = useClipboardResult(text);
  const copied = clipboard.status === "copied" ? t("common.copied") : undefined;
  const error = clipboard.status === "failed" ? t("channel.messageContent.copyFailed") : undefined;
  return <div className="c3-code-block">
    <div className="c3-code-actions lr-embedded-actions"><ChannelAction icon={copied ? "check" : "copy"}
      label={copied ?? t("channel.messageContent.copyCode")}
      quiet disabled={!text} onClick={clipboard.copy} /></div>
    <pre tabIndex={0}><code>{text}</code></pre>
    <small role="status" aria-atomic="true" className={error ? "c3-settings-error" : "visually-hidden"}>{error ?? copied}</small>
  </div>;
}

/** Raw messages stay unchanged. Only confirmed identity ranges become mention marks; a known person's opens their card. */
export function ChannelMessageContent({ message, users, selfUserId, onOpenMember }: {
  message: Pick<ChannelMessage, "text" | "mentions">; users: ReadonlyMap<string, ChannelUserSummary>; selfUserId?: string | null;
  onOpenMember?(id: string, trigger: HTMLButtonElement): void;
}) {
  const { marker, references, tokens } = useMemo(() => {
    // Markdown also decodes entities; neither raw nor decoded text may forge a reference.
    const decoded = markdown.utils.unescapeAll(message.text);
    let marker = "\uE000";
    while ([message.text, decoded].some(text => text.includes(marker) || text.toLowerCase().includes(encodeURI(marker).toLowerCase()))) {
      marker = String.fromCharCode(marker.charCodeAt(0) + 1);
    }
    const mentions = message.mentions ?? [];
    const references = mentions.map((mention, index) => ({ mention, marker: `${marker}${index}${marker}`,
      text: message.text.slice(mention.start, mention.end) }));
    let cursor = 0;
    const source = references.map(reference => {
      const plain = message.text.slice(cursor, reference.mention.start);
      cursor = reference.mention.end;
      return plain + reference.marker;
    }).join("") + message.text.slice(cursor);
    return { marker, references, tokens: markdown.parse(source, {}) };
  }, [message.text, message.mentions]);
  const restore = (text: string) => references.reduce((text, reference) => text.split(reference.marker).join(reference.text), text);
  const plain = (text: string, link: boolean): ReactNode => text.split(marker).map((part, index, parts) => {
    if (index % 2 === 0) return part;
    const reference = references[Number(part)];
    if (!reference || String(Number(part)) !== part) return marker + part + (index < parts.length - 1 ? marker : "");
    const user = users.get(reference.mention.userId);
    const mark = { className: `c3-message-mention${reference.mention.userId === selfUserId ? " is-self" : ""}`, title: user && memberName(user.id, user.name) };
    // A link holds no other control, so a mention in its label stays a mark.
    return user && onOpenMember && !link
      ? <button key={`${index}:${user.id}`} type="button" aria-haspopup="dialog" {...mark} onClick={event => onOpenMember(user.id, event.currentTarget)}>{reference.text}</button>
      : <mark key={index} {...mark}>{reference.text}</mark>;
  });
  function render(tokens: Token[]): ReactNode[] {
    let index = 0;
    function children(link = false): ReactNode[] {
      const result: ReactNode[] = [];
      while (index < tokens.length) {
        const token = tokens[index++], key = index;
        if (token.nesting === -1) break;
        if (token.type === "inline") result.push(<Fragment key={key}>{render(token.children ?? [])}</Fragment>);
        else if (token.type === "text") result.push(<Fragment key={key}>{plain(token.content, link)}</Fragment>);
        else if (token.type === "code_inline") result.push(<code key={key}>{restore(token.content)}</code>);
        else if (token.type === "fence" || token.type === "code_block") result.push(<CodeBlock key={key} text={restore(token.content)} />);
        else if (token.type === "softbreak" || token.type === "hardbreak") result.push(<br key={key} />);
        else if (token.nesting === 1) {
          const contentStart = index;
          const inner = children(link || token.tag === "a");
          if (token.tag === "a") {
            const href = references.reduce((href, reference) => href.split(encodeURI(reference.marker)).join(encodeURI(reference.text)),
              restore(String(token.attrGet("href") ?? "")));
            const hasLabel = tokens.slice(contentStart, index - 1).some(token => token.content.trim());
            // Chat links never navigate within the app or execute another URL scheme.
            result.push(isExternalLink(href)
              ? <a key={key} href={href} target="_blank" rel="noopener noreferrer">{hasLabel ? inner : href}</a> : <Fragment key={key}>{inner}</Fragment>);
          } else if (tags.has(token.tag)) result.push(createElement(token.tag, { key,
            ...(token.tag === "ol" && token.attrGet("start") ? { start: Number(token.attrGet("start")) } : {}) }, inner));
          else result.push(<Fragment key={key}>{inner}</Fragment>);
        }
      }
      return result;
    }
    return children();
  }
  return <div className="c3-message-markdown">{render(tokens)}</div>;
}
