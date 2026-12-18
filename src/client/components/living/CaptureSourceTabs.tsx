import { useCopy } from "../../ui/copy";
import { Glyph, type GlyphName } from "../../ui/icons";
import { navigateTabs } from "../../ui/tab-navigation";
import { WrappingSegmentedControl } from "./WrappingSegmentedControl";

const SOURCE_TABS = ["browser", "camera", "window", "display", "picker", "external"] as const;
export type SourceTab = (typeof SOURCE_TABS)[number];
export const SOURCE_ICONS = {
  browser: "globe",
  window: "window",
  display: "display",
  camera: "camera",
  picker: "share",
  external: "cast",
} satisfies Record<SourceTab, GlyphName>;

/** The tab lists the App's windows or screens, or opens the system's picker in their place. */
export const appSourceTab = (tab: SourceTab | undefined) => tab === "window" || tab === "display" || tab === "picker";

/** The kinds of source the picker offers, and the open one: the requested kind where it is offered, the system's picker
    in place of windows and screens where the App offers it, else the first kind offered. */
export function sourceTabs({ native, systemPicker, browser, camera, external, requested }: {
  /** The App's windows and screens, or its system picker, can be offered: the App is there, or its sources still load. */
  native: boolean;
  /** The App offers the system's picker in place of windows and screens. */
  systemPicker: boolean;
  /** This page can share itself from the browser, or start watching a webpage together. */
  browser: boolean;
  camera: boolean;
  /** OBS can send this share. */
  external: boolean;
  requested: SourceTab;
}): { tabs: SourceTab[]; active: SourceTab | undefined } {
  const tabs = SOURCE_TABS.filter(value => value === "browser" ? browser
    : value === "external" ? external
    : value === "camera" ? camera
    : native && (value === "picker") === systemPicker);
  const preferred = systemPicker && (requested === "window" || requested === "display") ? "picker" : requested;
  return { tabs, active: tabs.includes(preferred) ? preferred : tabs[0] };
}

/** The picker's tabs, one for each kind of source it offers. */
export function CaptureSourceTabs({ id, tabs, active, onSelect }: {
  /** The picker's id, which names each tab and the panel they control. */
  id: string;
  tabs: readonly SourceTab[];
  active: SourceTab | undefined;
  onSelect(tab: SourceTab): void;
}) {
  const { t } = useCopy();
  return <WrappingSegmentedControl
    className="lr-source-picker-tabs"
    role="tablist"
    aria-label={t("host.sourcePicker.title")}
    onKeyDown={navigateTabs}
  >
    {tabs.map((value) => (
      <button
        key={value}
        type="button"
        role="tab"
        id={`${id}-${value}`}
        className={active === value ? "is-selected" : undefined}
        data-source-tab={value}
        aria-controls={`${id}-panel`}
        aria-selected={active === value}
        aria-label={t(`host.sourcePicker.tab.${value}`)}
        tabIndex={active === value ? 0 : -1}
        onClick={() => {
          onSelect(value);
        }}
      >
        <Glyph name={SOURCE_ICONS[value]} size={20} />
        <span>{t(`host.sourcePicker.tab.${value}`)}</span>
      </button>
    ))}
  </WrappingSegmentedControl>;
}
