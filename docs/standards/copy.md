# Product Copy

Write familiar software labels and concise explanations. Give readers the
fact they need for their next decision. Use the [product names and role
labels](./naming.md#voice-and-terminology) they will see in Piik.

## Decide What To Say

1. Identify the reader and what they can do in this state. Follow the
   action from its defaults through the handler to the result. Check
   whose data or session changes and what the reader can verify. Name
   the person, room or file when it distinguishes two choices.
2. Write the controls first. Name the immediate action and place a
   condition beside the claim or control it qualifies. For a long task,
   say whether leaving or switching actions stops it when that affects
   the choice. Keep an exception when it prevents a mistake,
   protects data or tells someone which platform or package to use.
3. Read the screen without the proposed sentence. Remove repeated labels,
   implementation history, unsupported comparisons and reassurances that
   leave the decision unchanged. Keep accessible names and text equivalents
   for information conveyed by color, icons or diagrams.
4. Use the shortest accurate wording. Distinguish a missing capability, a
   denied permission and a failed attempt. Reuse a message across internal
   causes only when the outcome and next action agree.

| Context | What the reader needs | Example |
| --- | --- | --- |
| Button or menu | An action and, where needed, its object | Copy invitation · 复制邀请 |
| Field | Accepted input and the format needed to enter it | Room code, invitation link or channel address · 房间码、邀请链接或频道地址 |
| Setting | A name and any consequence the choice alone leaves unclear | Some settings may change if you switch ports. · 部分设置按端口保存，换端口后可能不同。 |
| Progress | Current operation and target, including automatic recovery | Reconnecting… · 正在重新连接…… |
| Empty state | What belongs here and one available action | No rooms yet. **Create room** · 还没有房间。**创建房间** |
| Unsupported feature | The unavailable capability and a usable alternative if known | This browser doesn't support screen sharing. · 此浏览器不支持屏幕共享。 |
| Failed operation | Observed failure and one useful next step | Port in use. Choose another port. · 端口已被占用，请更换端口。 |
| Uncertain outcome | Where to verify the result before retrying a write | Check the room list before creating another room. · 请先查看房间列表，确认房间是否已创建。 |
| Reset when a room code exists | The affected object, consequences and a matching action | Reset invitation? The old link and room code will stop working. **Reset** · 重置邀请？旧链接和房间码将失效。**重置** |

Three edits illustrate how context changes the wording.

| Context | Before | After | Why |
| --- | --- | --- | --- |
| Invitation panel with a separate password option | 复制免密邀请 | 复制邀请 | The option already shows the type. |
| Entry accepting links from other channels | 本频道邀请码或链接 | 房间码、邀请链接或频道地址 | The field accepts all three. Only the code depends on the current channel. |
| Windows download policy | Piik 已使用独立测试证书完成签名验证。 | 当前 Windows 版未签名。 | A visitor needs to know what to expect in the download. |

Keep details about the selected invitation type in its options. When a
reset leaves existing access in place, say so where someone deciding how
to remove access will see it. If a save fails after a permission change,
name the permission that took effect. Keep error codes and diagnostic
detail available in the troubleshooting surface. A retry belongs beside
the failure when repeating the action is safe.

## Fit The Surface

- **App and Web.** Use direct names for controls, settings, titles and
  status. Follow [media status](./media-status.md) for what the UI can
  assert. Keep a visible and accessible success signal. For example,
  a check mark beside **App** confirms a connection.
- **Website, README and film.** Start with a familiar use, cost and way
  to join. Keep important conditions in view. Put supporting explanations
  and links to configuration in the next layer. In introductions, pair the
  [brand line](./naming.md#voice-and-terminology) with a specific use.
  Follow the README introduction with features, limits and first steps.
  See [public introduction](./public-introduction.md) for placement.
- **Guides.** Start from the reader's situation. Distinguish opening an
  invitation, joining a channel, creating a room and running a server.
  Give prerequisites, exact visible actions and the expected result.
  Identify the right App or Server package. Mark optional steps as such.
- **Troubleshooting.** Title the page with the symptom. Put likely fixes
  first, show how to check success and defer rare cases and explanations
  to the [troubleshooting guide structure](./documentation.md).
  Include commands and exact configuration names where operators need them.
- **Policies.** State scope, who is accountable and what the reader can
  verify. Preserve required attribution and privacy disclosures. Keep
  test reports and approval correspondence with the verification evidence.
- **Release notes.** Put migration steps and affected users first. Separate
  the shared feature headline from each version's changes. Follow the
  [headline and maintenance rules](./versioning.md#release-notes).
- **Community and FAQ.** Separate questions from answers. Explain technical
  terms at first use. Public performance comparisons need matched evidence,
  including the conditions. An engineering goal alone supports no numerical
  claim about speed, latency or resource use.

## Tone And Languages

Use conventional verbs and familiar terms. “保存失败” and “无法连接” are
appropriate when accurate. In English, prefer active verbs and natural
contractions. Avoid filler, blame, invented causes and forced familiarity.
Use “你” where a pronoun helps in Chinese. A policy can identify the project
as the speaker. Keep labels and headings free of sentence-final periods.
Use sentence punctuation for complete messages. Break a long title into
a title and supporting detail. Navigation may use separators.

Reserve a playful line for an existing welcome, empty conversation,
waiting caption or game, brand introduction, film or community post.
Keep it separate and optional. Removing it must leave the state and action
clear. Choose references that make sense on their own in each language.
Show a celebration only after success. See the [visual language](./visual-language.md#playful-copy-lifecycle)
for visibility and rotation. Keep permissions, errors, confirmations,
settings, guides and policies factual.

Write independently in each [supported language](./naming.md#interface-languages).
Match actors, permissions, conditions, time windows, numbers and placeholders.
Use full-width punctuation in Chinese prose. Quote UI labels with “…” in
Simplified Chinese and 「…」 in Traditional Chinese. Separate Chinese from
Latin product names and numbers with a space, preserving exact identifiers
and natural units. Break headings between complete phrases. Keep numbers
and adjacent units legible at narrow widths, after animation and rotation.
Use the [translation guide](../guide/translating.md) for catalog checks.

## Review

Read the copy in its actual state. Is the first line useful? Is every
condition true? Can the person take the named action? Does the shorter
version preserve the consequence? Would removing a line hide a fact or
an accessible cue? Search results flag places to read in context. Word
counts and lists of phrases cannot decide these questions.

## References

- [Better Microcopy](https://github.com/rileycx/better-microcopy/blob/main/skills/better-microcopy/SKILL.md)
  informs the check against the handler and the labels alone.
- [Microsoft style and voice](https://learn.microsoft.com/en-us/style-guide/top-10-tips-style-voice)
  and [Ant Design Chinese copy](https://ant.design/docs/spec/copywriting-cn/)
  inform the choice of direct, familiar terms.
- [GOV.UK error messages](https://design-system.service.gov.uk/components/error-message/)
  and [GitHub Docs on action placement](https://github.com/github/docs/commit/dd5d4951e1129207deb2fbcd04327a036fc0adf0)
  place useful next actions where the reader needs them.
- [GOV.UK content checks](https://designnotes.blog.gov.uk/2026/11/03/creating-tools-for-scaling-generated-content/)
  inform the review of roles and obligations across examples.
- [Mailchimp voice and tone](https://styleguide.mailchimp.com/voice-and-tone/)
  and [NN/g microcopy guidance](https://www.nngroup.com/articles/3-cs-microcopy/)
  distinguish useful changes of tone from unnecessary embellishment.
- [Progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/)
  and [Google's documentation guidance](https://developers.google.com/style/timeless-documentation)
  inform the separation of current instructions from background and history.
