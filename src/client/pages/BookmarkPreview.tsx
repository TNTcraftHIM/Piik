import { useState } from "react";
import { SiteManagement, type SiteManagementProps } from "../components/living/SiteManagement";
import type { SiteBookmark } from "../lib/site-address";
import { Btn } from "../components/living/primitives";
import { useCopy } from "../ui/copy";

export function BookmarkPreview() {
  const { lang, t } = useCopy();
  const en = lang === "en";
  const [bookmarks, setBookmarks] = useState<SiteBookmark[]>([
    { id: "1", name: "Weekend living room", origin: "https://weekend.example" },
    { id: "2", name: "朋友们的放映室 · Friday night together", origin: "https://friends-movie-night.example" },
  ]);
  const [opened, setOpened] = useState("");
  const [approved, setApproved] = useState(["https://weekend.example", "https://approved-only.example"]);
  const [startup, setStartup] = useState("https://weekend.example");
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState(false);
  const [accessError, setAccessError] = useState<SiteManagementProps["accessError"]>();
  function checkAccess(site: string) {
    setAccessError(fail ? { site: site || startup || null, message: en ? "Preview: device operation failed." : "预览：设备操作失败。" } : undefined);
    if (fail) throw new Error("preview_failure");
  }
  return <section id="bookmark-preview" className="cp-section">
    <header className="cp-section-head"><div><h2>{t("client.sites.title")}</h2>
      <p>{en ? "Sample channels with independent bookmarks, device access and startup choices." : "示例频道：收藏、设备授权和启动设置各自独立。"}</p></div></header>
    <div className="cp-bookmark-tools"><label><input type="checkbox" checked={busy} onChange={event => setBusy(event.target.checked)} />{en ? "Busy" : "处理中"}</label><label><input type="checkbox" checked={fail} onChange={event => setFail(event.target.checked)} />{en ? "Fail operations" : "操作失败"}</label><Btn icon="star" size="compact" quiet title={{ text: en ? "8 channels" : "8 个频道" }} cap={{ text: en ? "8 channels" : "8 个频道" }} onClick={() => setBookmarks(Array.from({ length: 8 }, (_, index) => ({ id: String(index), name: index === 3 ? "朋友们的放映室 · A very long Friday night together" : `Living room ${index + 1}`, origin: `https://living-room-${index + 1}.example` })))} /></div>
    <div className="cp-card"><SiteManagement bookmarks={bookmarks} sites={approved} startup={startup} ownedSites={[]} busy={busy} accessError={accessError} currentOrigin="https://current.example" visited={["https://current.example", ...approved].filter(origin => !bookmarks.some(site => site.origin === origin))} onOpen={setOpened}
      onApprove={async origin => { checkAccess(origin); setApproved(current => [...current, origin]); }}
      onRevoke={async origin => { checkAccess(origin); setApproved(current => current.filter(site => site !== origin)); if (startup === origin) setStartup(""); }}
      onSave={async draft => { if (fail) throw new Error("preview_failure"); if (bookmarks.some(site => site.id !== draft.id && site.origin === draft.origin)) throw new Error("bookmark_exists"); setBookmarks(current => draft.id
        ? current.map(site => site.id === draft.id ? { ...draft, id: draft.id! } : site)
        : [...current, { ...draft, id: crypto.randomUUID() }]); }}
      onRemove={async id => { if (fail) throw new Error("preview_failure"); setBookmarks(current => current.filter(site => site.id !== id)); }} /></div>
    <output className="cp-bookmark-result" aria-live="polite">{opened && (en ? "Preview selected: " : "预览已选择：") + opened}</output>
  </section>;
}
