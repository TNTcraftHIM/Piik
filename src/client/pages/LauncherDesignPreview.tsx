import { useEffect, useState, type ComponentProps } from "react";
import { AppQuitSettings, type QuitChoice } from "./AppQuitSettings";
import { AppConnectionButton } from "../components/living/AppConnectionButton";
import { AppReleaseNotice } from "../components/living/AppReleaseNotice";
import { Btn } from "../components/living/primitives";
import { LauncherStart, LauncherWorkspace, type LauncherOpening } from "../components/living/LauncherWorkspace";
import { launchFailure, LauncherAddress, LauncherTunnelAddress, LauncherTemporaryAddress, SiteStartControls, siteActionNotes, PIIK_TUNNEL_SERVER, namedPublicAddress, type PublicEntryDraft } from "../components/living/LauncherForm";
import { pageMotion } from "../ui/animation";
import type { LauncherStage } from "../components/living/LauncherFigure";
import { addressCheckSchema, type TunnelAddress, type TemporaryAddress } from "../native/temporary-address";
import { SiteManagement } from "../components/living/SiteManagement";
import type { SiteBookmark } from "../lib/site-address";
import { ChannelInlineConfirm } from "../channel/components/ChannelInlineConfirm";
import { ChannelSettingsDialog, ChannelSettingsError } from "../channel/components/ChannelSettingsDialog";
import { Glyph } from "../ui/icons";
import { useCopy } from "../ui/copy";
import { invalidSiteAddressMessage, publicSiteOrigin, siteEntryURL } from "../lib/site-address";
import type { AppMode } from "../lib/app-launch";
import "../components/living/site-bookmarks.css";
import "./launcher-design-preview.css";

type PreviewDestination = SiteBookmark & { invitation?: string };
type LauncherPlace = NonNullable<ComponentProps<typeof SiteManagement>["launcher"]>["place"];
const VISITED = ["https://friends-movie-night.example", "https://k7qmvxrw3nfpld5s.tunnel.example"];

/** Presentation sandbox: all site, approval and launch state is local to this preview. */
export function LauncherDesignPreview() {
  const { t, lang } = useCopy();
  const en = lang === "en";
  const samples: SiteBookmark[] = [
    { id: "weekend", name: en ? "Weekend cinema" : "周末放映室", origin: "https://weekend.example" },
    { id: "studio", name: en ? "Make something together" : "一起做点东西", origin: "https://studio.example" },
    { id: "friends", name: en ? "Friends’ living room" : "朋友们的客厅", origin: "https://friends.example" },
  ];
  const sampleLAN = [
    { address: "192.168.1.24", name: "Wi-Fi" },
    { address: "192.168.50.12", name: en ? "Ethernet" : "以太网" },
  ];

  const query = new URLSearchParams(location.search);
  const app = query.has("app") ? <AppConnectionButton connected discovery={{
    connect: async () => `${query.get("app-origin") ?? location.origin}/app?site=${encodeURIComponent(location.origin)}`,
    health: async () => ({}), compatibilityIssue: () => null,
  }} /> : null;
  const [sites, setSites] = useState<SiteBookmark[]>(query.get("state") === "empty" ? [] : samples);
  const [siteState, setSiteState] = useState(query.get("state"));
  const ready = siteState === "ready";
  // A start answers after `?start=<ms>`; `?start` alone never does.
  const [progress, setProgress] = useState<"starting" | "done">();
  const stage: LauncherStage = progress ?? (ready ? "ready" : "off");
  async function start() {
    const pressed = performance.now(), answer = query.get("start");
    setProgress("starting");
    if (answer === "") return;
    await new Promise(resolve => setTimeout(resolve, Number(answer)));
    await pageMotion("launch-draw", pressed);
    setProgress("done");
    await pageMotion("launch-show");
    setProgress(undefined);
    setSiteState("ready");
  }
  const [retryAt] = useState(() => performance.now() + 32_000);

  // A running site's temporary address in each of its states: `?state=ready&address=...`.
  const addressSamples: Record<string, TemporaryAddress> = {
    acquiring: { state: "acquiring", attempt: 1 },
    retrying: { state: "acquiring", attempt: 5, retryAt, manualRetryAt: retryAt - 22_000,
      lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "allocation-http-status", httpStatus: 429 } } },
    registration: { state: "acquiring", attempt: 2, retryAt, manualRetryAt: retryAt - 32_000,
      lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "awaiting-edge-registration" } } },
    published: { state: "published", origin: "https://weekend-couch-sample.trycloudflare.com" },
    stopped: { state: "unavailable", reason: "tunnel-stopped" },
    unavailable: { state: "unavailable", reason: "tunnel-exited", status: 1, provider: { stage: "edge-registered" } },
  };
  const sampleAddress = addressSamples[query.get("address") ?? ""];
  const notes = siteActionNotes(sampleAddress);
  // A tunnel node's address, alone or after the temporary one: `?state=ready&tunnel=...`.
  const server = "https://tunnel.example", tunnelURL = "https://k7qmvxrw3nfpld5s.tunnel.example";
  const tunnelSamples: Record<string, TunnelAddress> = {
    connecting: { server, state: "connecting" }, reconnecting: { server, state: "connecting", url: tunnelURL },
    active: { server, state: "active", url: tunnelURL }, offline: { server, state: "offline", url: tunnelURL },
    "different-channel": { server, state: "active", url: tunnelURL, check: "different_channel" },
    unverified: { server, state: "active", url: tunnelURL, check: "unverified" },
    revoked: { server, state: "offline" },
    unavailable: { server, state: "unavailable", url: tunnelURL, reason: "transport" },
    recovering: { server, state: "unavailable", url: tunnelURL, reason: "transport", retryAt, manualRetryAt: retryAt - 32_000 },
    limited: { server, state: "unavailable", url: tunnelURL, reason: "rate_limited", retryAt, manualRetryAt: retryAt },
    "limited-only": { server, state: "unavailable", url: tunnelURL, reason: "rate_limited", manualRetryAt: retryAt },
    capacity: { server, state: "unavailable", reason: "capacity", manualRetryAt: retryAt - 32_000 },
    "join-key": { server, state: "unavailable", reason: "join_key" },
    superseded: { server, state: "unavailable", url: tunnelURL, reason: "superseded" },
    lapsed: { server, state: "unavailable", url: tunnelURL, reason: "credential" },
    "version-retired": { server, state: "unavailable", url: tunnelURL, reason: "version_retired" },
    retiring: { server, state: "retiring", url: tunnelURL, retiring: true },
    "retire-failed": { server, state: "unavailable", url: tunnelURL, retiring: true },
    replacing: { server, state: "retiring", url: tunnelURL, retiring: true, replacing: true },
    "replace-failed": { server, state: "unavailable", url: tunnelURL, retiring: true, replacing: true },
  };
  const sampleTunnel = tunnelSamples[query.get("tunnel") ?? ""];
  // A newer release with its authored headline, under everything else: `?update`.
  const update = query.has("update") && <AppReleaseNotice update={{ kind: "update-available", version: "v3.2.1", revision: null,
    headline: {
      en: { title: "Keep the same channel address", description: "With Piik Tunnel, friends can use the same address after you restart your channel. You can also use a temporary address or your own domain." },
      "zh-CN": { title: "重开频道，地址不变", description: "使用 Piik 隧道，重启频道后朋友仍能用原地址回来。你也可以继续用临时地址或自己的域名。" },
    },
    url: "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.2.1", releaseURL: "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.2.1" }} />;
  const [dialog, setDialog] = useState<"bookmarks" | "add" | "host" | "settings">();
  const [managedOrigin, setManagedOrigin] = useState<string>();
  const [approved, setApproved] = useState(() => query.get("state") === "empty" ? [] : ["https://weekend.example", ...VISITED]);
  const [startup, setStartup] = useState("");
  const [quitChoice, setQuitChoice] = useState<QuitChoice>("ask");
  const revoke = (origin: string) => { setApproved(items => items.filter(item => item !== origin)); if (startup === origin) setStartup(""); };
  const [address, setAddress] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [mode, setMode] = useState<AppMode>("link");
  const [lanAddress, setLanAddress] = useState(sampleLAN[0]!.address);
  const savedPort = 8787;
  const [port, setPort] = useState(savedPort);
  // A start that failed, as the App reports it: at the port, or for a reason the form cannot point to.
  const failedReason = query.get("failure") ?? undefined;
  const portFailed = failedReason === "local-port";
  const failure = failedReason === undefined ? null : launchFailure(failedReason, "The room service stopped before it was ready.");
  const [publicEntry, setPublicEntry] = useState<PublicEntryDraft>({ source: "automatic", provider: "tunnel", origin: "https://piik.example", tunnelServer: PIIK_TUNNEL_SERVER });
  const [confirming, setConfirming] = useState(false);
  const [publicError, setPublicError] = useState<string>();
  const [notice, setNotice] = useState("");
  const [defaultProfile, setDefaultProfile] = useState<{ name: string; avatar: string | null }>({ name: "", avatar: null });
  const [profileRequested, setProfileRequested] = useState(false);
  // Nothing answers here: the sample stays at its last step until it is cancelled.
  const [opening, setOpening] = useState<LauncherOpening>();
  function openSite(site: PreviewDestination) { setOpening({ name: site.name || new URL(site.origin).host, arriving: false }); }
  useEffect(() => {
    if (!opening || opening.arriving) return;
    const timer = setTimeout(() => setOpening({ ...opening, arriving: true }), 1800);
    return () => clearTimeout(timer);
  }, [opening]);
  const add = () => { setManagedOrigin(undefined); setDialog("add"); };
  // The person's own site, and what this device found when it asked it: `?state=ready&own=unverified`.
  const ownCheck = addressCheckSchema.safeParse(query.get("own")).data;
  const addressPanel = (ownCheck || sampleAddress || sampleTunnel) && <>
    {ownCheck && <LauncherAddress address="https://share.example.com:8443" check={ownCheck} onCheck={() => {}} />}
    {sampleAddress && <LauncherTemporaryAddress address={sampleAddress} onRetry={async () => {}} onReplace={async () => {}} onCancel={async () => {}} />}
    {sampleTunnel && <LauncherTunnelAddress tunnel={sampleTunnel} {...ready ? { onRetry: async () => {}, onRenew: async () => {}, onReplace: async () => {} } : {}}
      onRetire={async () => {}} />}
  </>;
  const visited = approved.filter(origin => !sites.some(site => site.origin === origin));
  const directory = (place?: LauncherPlace) => <SiteManagement bookmarks={sites} sites={approved} visited={place === "visited" ? visited : undefined} initialOrigin={place ? undefined : managedOrigin} adding={!place && dialog === "add"}
        launcher={place && { place, manage: (origin: string) => { setManagedOrigin(origin); setDialog("bookmarks"); }, managing: dialog === "bookmarks" ? managedOrigin : undefined }}
        onDone={place ? undefined : () => setDialog(undefined)} startup={startup} ownedSites={[]} localSite={ready ? "http://127.0.0.1:8787" : undefined} publicAddress={addressPanel} busy={false}
        onApprove={async origin => setApproved(items => [...items, origin])}
        onRevoke={async origin => revoke(origin)}
        onSave={async draft => { if (sites.some(site => site.id !== draft.id && site.origin === draft.origin)) throw new Error("bookmark_exists"); setSites(items => draft.id ? items.map(item => item.id === draft.id ? { ...draft, id: draft.id! } : item) : [...items, { ...draft, id: crypto.randomUUID() }]); }} onRemove={async id => setSites(items => items.filter(item => item.id !== id))} onOpen={origin => { setDialog(undefined); openSite({ id: origin, name: sites.find(site => site.origin === origin)?.name ?? "", origin }); }} />;
  return <div className="lr-app lr-launcher-page">
    <main><LauncherWorkspace header={{ appVersion: "3.0", appControl: app, diagnostics: false }}
      directory={compact => directory(compact ? "rail" : "sidebar")}
      visited={visited.length > 0 && directory("visited")}
      onAddBookmark={add}
      profile={{
        name: defaultProfile.name,
        avatar: defaultProfile.avatar,
        ready: true,
        busy: false,
        editRequested: profileRequested,
        onEditRequestHandled: () => setProfileRequested(false),
        onSave: async update => {
          setDefaultProfile(previous => ({
            name: update.name !== undefined ? update.name : previous.name,
            avatar: update.avatar !== undefined ? update.avatar : previous.avatar,
          }));
        },
      }}
      stage={stage} opening={opening} onSettings={() => setDialog("settings")} footer={update}
      invitationForm={<>
        <form className="lr-site-bookmark-open" onSubmit={event => { event.preventDefault(); const url = siteEntryURL(address); setInvalid(!url); if (url) openSite({ id: "invitation", name: "", origin: url.origin, invitation: url.href }); }}>
          <label><span>{t("client.bookmarks.openInvitation")}</span><span className="lr-input"><Glyph name="link" size={18} /><input value={address} disabled={!!opening} onChange={event => { setAddress(event.target.value); setInvalid(false); }} aria-label={t("client.bookmarks.invitationAddress")} placeholder={t("client.bookmarks.addressPlaceholder")} inputMode="url" autoCapitalize="none" spellCheck={false} aria-invalid={invalid} aria-describedby={invalid ? "ld-invite-hint" : undefined} /></span></label>
          {opening ? <Btn icon="x" size="compact" title="common.cancel" cap="common.cancel" onClick={event => { event?.preventDefault(); setOpening(undefined); }} />
            : <Btn icon="arrowRight" size="compact" type="submit" title="client.bookmarks.open" cap="client.bookmarks.open" />}
        </form>
        {invalid && <p id="ld-invite-hint" role="alert">{t(invalidSiteAddressMessage(address))}</p>}
      </>}
      published={siteState === "configured" ? t("client.launcher.publishedExternal", { address: "piik.example" }) : undefined}
      siteActions={<>
        <Btn icon="settings" quiet title="client.launch.change" cap="client.launch.change" disabled={stage === "starting" || stage === "done"}
          onClick={() => { setConfirming(false); setDialog("host"); }} />
        {ready && <ChannelInlineConfirm icon="stop" quiet label={t("client.launch.stop")} question={t(notes.stop)}
          onConfirm={() => setSiteState("configured")} />}
      </>}
      startAction={stage === "ready"
        ? <Btn icon="arrowRight" tone="primary" title="client.connect.continue" cap="client.connect.continue" onClick={() => openSite({ id: "local", name: en ? "My living room" : "我的客厅", origin: "https://my-place.example" })} />
        : <LauncherStart stage={stage} onStart={() => void start()} />}
      >{dialog !== "host" && <ChannelSettingsError error={failure} />}{addressPanel}
    </LauncherWorkspace>{notice && <output aria-live="polite">{notice}</output>}</main>
    <details className="ld-preview-tools"><summary>{en ? "Design preview · sample states" : "外观原型 · 示例状态"}</summary><div>{([
      ["empty", en ? "Empty directory" : "空目录"], ["loaded", en ? "Saved channels" : "已收藏频道"], ["ready", en ? "Channel ready" : "频道就绪"],
    ] as const).map(([state, text]) => <Btn key={state} icon={state === "ready" ? "check" : state === "empty" ? "plus" : "star"} quiet size="dense" title={{ text }} cap={{ text }} onClick={() => { setSites(state === "empty" ? [] : samples); setApproved(state === "empty" ? [] : ["https://weekend.example", ...VISITED]); setSiteState(state === "loaded" ? "configured" : state); setNotice(""); }} />)}</div></details>
    {(dialog === "bookmarks" || dialog === "add") && directory()}
    {dialog === "settings" && <AppQuitSettings bookmarks={sites} onClose={() => setDialog(undefined)}
      profile={defaultProfile} onEditProfile={() => setProfileRequested(true)}
      startup={{ value: startup, canStartOwned: ready, sites: approved, busy: false, onChange: setStartup }}
      quit={{ value: quitChoice, background: true, busy: false, onChange: setQuitChoice }}
      access={{ sites: approved, busy: false, onRevoke: revoke }} />}
    {dialog === "host" && <ChannelSettingsDialog title={t("client.launch.change")} error={portFailed ? null : failure}
      onClose={() => setDialog(undefined)}>
      <form id="ld-host-form" className="c3-settings-panels lr-client-launch-panel" onSubmit={event => {
        event.preventDefault();
        const named = mode === "link" ? namedPublicAddress(publicEntry) : undefined;
        if (named !== undefined && !publicSiteOrigin(named)) { setPublicError(t("client.launch.invalidPublicAddress")); return; }
        if (ready) { setConfirming(true); return; }
        setSiteState("ready"); setDialog(undefined); setNotice(en ? "Showing the ready state in this preview." : "频道就绪状态已在原型中展示。");
      }}>
        <SiteStartControls restart={ready ? { note: notes.restart, confirming, cancel: () => setConfirming(false), confirm: () => setDialog(undefined) } : undefined}
          form="ld-host-form" mode={mode} onModeChange={setMode} port={{ value: port, saved: savedPort, failed: portFailed, onChange: setPort }}
          retry={failure !== null}
          publicEntry={{ ...publicEntry, localAddress: `http://127.0.0.1:${port}`, error: publicError, onChange: next => { setPublicEntry(next); setPublicError(undefined); } }}
          lan={{ addresses: sampleLAN, selected: lanAddress, onChange: setLanAddress }} />
      </form>
    </ChannelSettingsDialog>}
  </div>;
}
