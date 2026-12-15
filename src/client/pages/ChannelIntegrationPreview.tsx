import { useState } from "react";
import { AppHeader } from "../components/living/Header";
import { PawnSvg } from "../components/living/Pawn";
import { StageTv } from "../components/living/Stage";
import { Glyph } from "../ui/icons";
import { useCopy } from "../ui/copy";
import { channelErrorPresentation } from "../ui/error-presentation";
import { ChannelAction } from "../channel/components/ChannelAction";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { ConnectionField, ObsConnection } from "../channel/components/ChannelExternalInput";
import "./channel-integration-preview.css";

const textCommand = 'node --import tsx crates/browser/examples/text-participant.ts --url wss://YOUR_CHANNEL_HOST/channel --origin https://YOUR_CHANNEL_HOST --room YOUR_ROOM_ID --name "Build notices"';
const textExample = "https://github.com/TNTcraftHIM/Piik/blob/main/crates/browser/examples/README.md";
const obsKey = "EXAMPLE_ONLY.whip.input_permit";
const obsEndpoint = "https://inert.example/whip/owned-input";

/** Shared integration controls with inert values; no Session or device access. */
export function ChannelIntegrationPreview() {
  const { lang, t } = useCopy(), zh = lang === "zh";
  const copy = (cn: string, en: string) => zh ? cn : en;
  const [input, setInput] = useState<{ state: "idle" | "waiting" | "live" | "stopped" | "revoked" | "error"; error?: string }>(() => {
    const error = new URLSearchParams(location.search).get("obs-error");
    return error ? { state: "error", error } : { state: "idle" };
  });
  const { state } = input;
  const [panel, setPanel] = useState<"bot" | "obs" | null>(state === "error" ? "obs" : null);
  const close = () => setPanel(null);
  const permitted = state !== "idle" && state !== "revoked";
  const inputLabel = state === "error" ? channelErrorPresentation(input.error ?? null, t, "channel.error.externalInputFailed").message
    : state === "live" ? copy("正在接收示例画面", "Receiving sample picture")
    : state === "waiting" ? copy("等待 OBS 推流", "Waiting for OBS")
      : state === "stopped" ? copy("OBS 已停止，等待重新推流", "OBS stopped; waiting for another stream")
        : state === "revoked" ? copy("输入许可已撤销", "Input permit revoked") : copy("尚未开启 OBS 输入", "OBS input is off");
  return <div className="lr-app c3-integration-preview">
    <AppHeader appControl={null} diagnosticControl={null} />
    <main className="lr-room c3-integration-main">
      <header><p className="c3-integration-design-note" role="note">{copy("工具接入预览；连接值仅作示例", "Integration preview; connection values are examples")}</p>
        <h1>{copy("把你的工具接进来", "Bring your tools along")}</h1>
        <p>{copy("让独立客户端参与聊天，或使用本机 OBS 分享画面。", "Connect an independent text client, or share pictures from local OBS.")}</p>
      </header>
      <div className="c3-integration-cards">
        <section className="c3-integration-card">
          <div className="c3-integration-scope"><Glyph name="chat" size={20} /><span>{copy("独立客户端", "Independent client")}</span></div>
          <h2>{copy("文字自动化", "Text automation")}</h2>
          <div className="c3-integration-person"><PawnSvg color="var(--pawn-2)" /><div><strong>{copy("给房间添个小帮手", "A little help for your room")}</strong>
            <small>{copy("使用自己的普通用户身份", "Uses its own ordinary user identity")}</small></div></div>
          <p>{copy("在你自己的进程中读取已获准房间的消息与历史，发送通知和回复。", "Read messages and history in rooms your client can access, and send notifications and replies from your own process.")}</p>
          <ChannelAction icon="chat" label={copy("查看接入示例", "View client example")} onClick={() => setPanel("bot")} />
        </section>
        <section className="c3-integration-card">
          <div className="c3-integration-scope"><Glyph name="cast" size={20} /><span>{copy("开始分享时选择画面", "Choose a source when starting a share")}</span></div>
          <h2>OBS / WHIP</h2>
          <StageTv label={copy("OBS 输入预览", "OBS input preview")}>
            <div className={`c3-integration-picture${state === "live" ? " is-live" : ""}`}>
              <Glyph name={state === "live" ? "window" : "cast"} size={38} />
              <span>{state === "live" ? copy("示例节目画面", "Sample program picture") : "OBS"}</span>
            </div>
          </StageTv>
          <p role="status">{inputLabel}</p>
          <ChannelAction icon="cast" label={permitted ? copy("查看输入连接", "View input connection") : copy("使用 OBS 画面", "Use OBS picture")}
            onClick={() => { if (!permitted) setInput({ state: "waiting" }); setPanel("obs"); }} />
          {permitted && <ChannelAction icon={state === "live" ? "pause" : "play"} quiet
            label={state === "live" ? copy("模拟 OBS 停止推流", "Simulate OBS stopping") : copy("模拟收到画面", "Simulate incoming picture")}
            onClick={() => setInput({ state: state === "live" ? "stopped" : "live" })} />}
        </section>
      </div>
    </main>
    {panel === "bot" && <ChannelSettingsDialog title={copy("接入文字客户端", "Connect a text client")} caption={copy("使用普通用户身份参与房间", "Join rooms as an ordinary user")} compact onClose={close}>
      <div className="c3-settings-panels c3-integration-panel">
        <p>{copy("在自己的 Node 进程中运行仓库示例。它建立独立用户身份，通过现有聊天接口读取历史、发送消息，并响应新的 !ping 消息。", "Run the repository example in your own Node process. It creates an independent user identity, reads history and sends messages through the existing chat API, and replies to new !ping messages.")}</p>
        <ConnectionField label={copy("示例命令（先替换频道主机名和房间编号）", "Example command (replace the channel hostname and room ID first)")} value={textCommand} />
        <p>{copy("私密房间仍需现有邀请或密码。凭据由外部进程本地管理；此页面不创建身份或密钥。", "Private rooms still require an existing invitation or password. Credentials stay with the external process; this page creates no identity or key.")}</p>
        <p>{copy("示例默认只在内存保留身份。需要恢复同一用户时，按接入说明选择本地身份文件；发送失败会明确返回错误。", "The example keeps its identity in memory by default. To restore the same user, follow the instructions for an optional local identity file. Failed sends return an error.")}</p>
        <a href={textExample} target="_blank" rel="noopener noreferrer">{copy("查看示例与完整接入说明", "Read the example and setup instructions")}</a>
      </div>
    </ChannelSettingsDialog>}
    {panel === "obs" && permitted && <ChannelSettingsDialog title="OBS / WHIP" compact onClose={close}>
      <ObsConnection input={{ endpoint: obsEndpoint, token: obsKey, state: state === "stopped" ? "waiting" : state, error: input.error }}
        busy={false} onCancel={() => { setInput({ state: "revoked" }); close(); }} />
    </ChannelSettingsDialog>}
  </div>;
}
