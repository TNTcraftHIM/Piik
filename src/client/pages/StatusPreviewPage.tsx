import { useState } from "react";
import { AppHeader } from "../components/living/Header";
import { PageLoading } from "../components/living/WaitingStatus";
import { StartupFailure } from "../components/living/StartupFailure";
import { useCopy, type CopyKey } from "../ui/copy";
import { locales } from "../locales";
import "./status-preview.css";
import { usePreviewAnchor } from "./use-preview-anchor";
import { usePreviewReducedMotion } from "./use-preview-reduced-motion";
import { ChannelEntryPreview } from "./ChannelEntryPreview";

export function StatusPreviewPage() {
  const query = new URLSearchParams(location.search);
  return query.has("channel-entry") ? <ChannelEntryPreview /> : query.has("startup-failure")
    ? <StartupFailure /> : <StatusCatalog />;
}

function StatusCatalog() {
  usePreviewAnchor();
  const { lang, t } = useCopy();
  const [reducedMotion, setReducedMotion] = useState(false);
  usePreviewReducedMotion(reducedMotion);
  const [loadingLabel, setLoadingLabel] = useState<CopyKey | "">("client.launch.starting");
  const waitingLines = locales[lang].playful.waiting;

  return (
    <div className="lr-app sp-page" data-comic-reduced-motion={reducedMotion || undefined}>
      <AppHeader appControl={null} diagnosticControl={null} homeHref="/__status-preview" />
      <main className="sp-main">
        <header className="sp-heading">
          <h1>加载与等待</h1>
          <label className="sp-motion"><input type="checkbox" checked={reducedMotion}
            onChange={(event) => setReducedMotion(event.target.checked)} />减少动态效果</label>
        </header>
        <section className="sp-catalog" id="waiting-preview">
          <header>
            <p>页面加载时附一句静态短句，频道访问验证只显示真实状态。App 启动保留一句次要短句，每 15 秒轮换，隐藏时暂停；连续等待中的状态变化不会重新抽句。</p>
          </header>
          <p><a href="/__status-preview?startup-failure">{t("startup.failed")}</a></p>
          <label>入口状态 <select value={loadingLabel} onChange={event => setLoadingLabel(event.target.value as CopyKey | "")}>
            <option value="common.loading">页面加载</option>
            <option value="gate.checking">正在验证频道访问</option>
            <option value="client.launch.starting">App 启动</option>
            <option value="">结束等待</option>
          </select></label>
          <div className="sp-loading-preview">
            {loadingLabel ? <PageLoading label={loadingLabel} still={reducedMotion}
              waitingCaption={loadingLabel === "client.launch.starting"} /> : <span>等待组件已卸载。</span>}
          </div>
          <details className="sp-title-catalog"><summary>等待短句 · {waitingLines.length} 条</summary>
            <ol>{waitingLines.map(line => <li key={line}>{line}</li>)}</ol>
          </details>
        </section>
        <footer className="sp-footnote">
          <p>这是开发预览：说明固定中文，控件和漫画跟随右上角语言与明暗主题。</p>
          <a href="/__tooltip-preview">全部操作漫画与指标</a>
        </footer>
      </main>
    </div>
  );
}
