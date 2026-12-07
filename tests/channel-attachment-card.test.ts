import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { ChannelAttachment } from "../src/client/channel/components/ChannelAttachment";
import type { ChannelAttachments } from "../src/client/channel/attachments";
import { setCopy, t } from "../src/client/ui/copy";
import { SurfaceDocument } from "../src/client/ui/panel-window";

beforeEach(() => setCopy({ lang: "zh" }));

function renderCard(availability: boolean | undefined, busy = false, error: string | null = null, mediaType = "image/png", savedCopy = false) {
  const client = {
    subscribe: () => () => {},
    status: () => ({ busy, error }),
    progress: () => undefined,
    hasSavedCopy: () => savedCopy,
    originalAvailability: () => availability,
  };
  const card = createElement(ChannelAttachment, {
    client: client as unknown as ChannelAttachments,
    roomId: "room",
    messageSeq: 10,
    file: { id: "image", name: "room.png", mediaType, size: 1024, sha256: "0".repeat(64) },
  });
  const value = savedCopy ? { defaultView: { piikRevealDownload: async () => "revealed" } } as unknown as Document : null;
  return renderToStaticMarkup(createElement(SurfaceDocument.Provider, { value }, card));
}

describe("attachment original availability", () => {
  it("offers the ordinary download for an unfamiliar image subtype", () => {
    const markup = renderCard(true, false, null, "image/x-piik-test");
    expect(markup.match(/<button\b/g)).toHaveLength(1);
    expect(markup).toContain(t("zh", "channel.attachment.download"));
    expect(markup).not.toContain('disabled=""');
  });

  it("keeps the filename and size when the original is unavailable", () => {
    const markup = renderCard(false);
    expect(markup).toContain("room.png");
    expect(markup).toContain("1 KiB");
    expect(markup.match(/<button\b[^>]* disabled=""/g)).toHaveLength(2);
    expect(markup).toContain(t("zh", "channel.attachment.sourceUnavailable"));
  });

  it.each([undefined, true])("leaves both actions available when availability is %s", availability => {
    const markup = renderCard(availability);
    expect(markup).not.toContain('disabled=""');
    expect(markup).not.toContain(t("zh", "channel.attachment.sourceUnavailable"));
  });

  it("keeps cancellation available after the sender leaves an active transfer", () => {
    const markup = renderCard(false, true);
    expect(markup.match(/<button\b[^>]* disabled=""/g)).toHaveLength(1);
    expect(markup).toContain(t("zh", "channel.attachment.cancelDownload"));
    expect(markup).not.toContain(t("zh", "channel.attachment.sourceUnavailable"));
  });

  it.each([undefined, true])("labels the actionable retry with the filename when availability is %s", availability => {
    const markup = renderCard(availability, false, "file_transfer_interrupted");
    expect(markup).toContain(`aria-label="${t("zh", "common.retry")}、room.png"`);
    expect(markup).toContain(t("zh", "channel.attachment.transferInterrupted"));
    expect(markup).not.toContain('disabled=""');
  });

  it("keeps an interruption visible while the original is unavailable", () => {
    const markup = renderCard(false, false, "file_transfer_interrupted");
    expect(markup).toContain(t("zh", "channel.attachment.transferInterrupted"));
    expect(markup).toContain(t("zh", "channel.attachment.sourceUnavailable"));
    expect(markup).not.toContain(t("zh", "common.retry"));
  });

  it("keeps a failed native save visible when the sender leaves", () => {
    const markup = renderCard(false, false, "download_failed");
    expect(markup).toContain(t("zh", "channel.attachment.saveFailed"));
    expect(markup).toContain(t("zh", "channel.attachment.sourceUnavailable"));
  });

  it("keeps a failed transfer visible when the sender leaves", () => {
    const markup = renderCard(false, false, "file_storage_full");
    expect(markup).toContain(t("zh", "channel.attachment.storageFull"));
    expect(markup).toContain(t("zh", "channel.attachment.sourceUnavailable"));
  });

  it("offers to locate a saved file while its sender is unavailable and retires the action if the file is missing", () => {
    const savedMarkup = renderCard(false, false, null, "application/octet-stream", true);
    expect(savedMarkup).toContain(t("zh", "channel.attachment.revealSaved"));
    expect(savedMarkup).not.toContain('disabled=""');
    expect(savedMarkup).not.toContain(t("zh", "channel.attachment.sourceUnavailable"));
    const markup = renderCard(false, false, "saved_copy_missing", "application/octet-stream");
    expect(markup).toContain(`${t("zh", "channel.attachment.savedCopyMissing")} ${t("zh", "channel.attachment.sourceUnavailable")}`);
    expect(markup).not.toContain(t("zh", "channel.attachment.revealSaved"));
    expect(markup).toContain('disabled=""');
    const availableMarkup = renderCard(true, false, "saved_copy_missing");
    expect(availableMarkup).toContain(t("zh", "channel.attachment.savedCopyMissing"));
    expect(availableMarkup).not.toContain('disabled=""');
  });
});
