import { createElement, Fragment, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { vi } from "vitest";
import { CaptureSourcePicker } from "../../src/client/components/living/CaptureSourcePicker";
import * as elementSize from "../../src/client/lib/use-element-size";

type Props = ComponentProps<typeof CaptureSourcePicker>;
type PickerProps = Partial<Props> & Pick<Props, "nativeSources">;

/** The picker with what every share gives it. Its settings are the chosen source's own options. */
export const sourcePicker = (props: PickerProps) => createElement(CaptureSourcePicker, {
  settings: source => createElement(Fragment, null, source.picture, source.sound), settingsSummary: null,
  loadCameras: async () => {}, soundCarrier: () => undefined, onOptions() {}, onWatch() {},
  onBrowser() {}, onCamera() {}, onNative() {}, onPreview: async () => null, onRefresh() {}, onCancel() {}, ...props,
});

export const renderSourcePicker = (props: PickerProps) => renderToStaticMarkup(sourcePicker(props));

/** The picker in a panel wide enough to hold the settings beside the sources. */
export function renderWideSourcePicker(props: PickerProps) {
  const layout = vi.spyOn(elementSize, "useElementLayout").mockReturnValue([() => undefined, { split: true }]);
  try { return renderSourcePicker(props); } finally { layout.mockRestore(); }
}
