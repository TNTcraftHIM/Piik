import { DiagnosticScope } from "../components/living/ReportProblem";
import { useState } from "react";
import { PreviewHeader } from "./PreviewHeader";
import { ChannelSiteEntry } from "../channel/components/ChannelSiteEntry";
import { channelErrorPresentation } from "../ui/error-presentation";
import { useCopy } from "../ui/copy";

const cases = [
  { value: "connecting", zh: "连接中", en: "Connecting", error: null },
  { value: "retrying", zh: "重试中", en: "Retrying", error: null },
  { value: "offline", zh: "连接断开", en: "Disconnected", error: "disconnected" },
  { value: "runtime", zh: "组件加载失败", en: "Components unavailable", error: "room_runtime_unavailable" },
  { value: "page-version", zh: "页面需要刷新", en: "Page needs reloading", error: "page_update_required" },
  { value: "site-version", zh: "频道需要更新", en: "Channel needs updating", error: "domain_update_required" },
  { value: "admission", zh: "无法加入频道", en: "Couldn’t join channel", error: "invalid_credential" },
  { value: "browser", zh: "浏览器不支持", en: "Browser unsupported", error: "webassembly_unavailable" },
] as const;

/** Sample failures use the actual entry surface without opening a room session. */
export function ChannelEntryPreview() {
  const { t, lang } = useCopy();
  const zh = lang === "zh";
  const [selected, setSelected] = useState("offline");
  const [action, setAction] = useState<"retry" | null>(null);
  const sample = cases.find(value => value.value === selected)!;
  const channel = {
    error: sample.error,
    connection: sample.value === "connecting" ? "connecting" as const : sample.value === "retrying" ? "reconnecting" as const : "closed" as const,
    reconnect: () => setAction("retry"),
    canReplaceAttempt: () => true,
  };
  return <div className="lr-app sp-page">
    <PreviewHeader />
    <div className="sp-main">
      <h1>{zh ? "频道连接" : "Channel connection"}</h1>
      <label className="sp-failure-choice">{zh ? "状态示例" : "Sample state"}
        <select className="lr-input" value={selected} onChange={event => { setSelected(event.target.value); setAction(null); }}>
          {cases.map(value => <option key={value.value} value={value.value}>{zh ? value.zh : value.en}</option>)}
        </select>
      </label>
      <p role="status">{action === "retry" ? (zh ? "预览已收到重连操作。" : "Reconnect action received in this preview.")
        : (zh ? "正式组件与示例状态，不会连接频道。" : "Production components with sample states; no channel connection.")}</p>
    </div>
    <DiagnosticScope><ChannelSiteEntry key={sample.value} channel={channel}
      failure={channelErrorPresentation(sample.error, t)} /></DiagnosticScope>
  </div>;
}
