import { useState } from "react";
import { AppQuitSettings } from "./AppQuitSettings";
import { AppConnectionButton } from "../components/living/AppConnectionButton";
import { AppReleaseNotice } from "../components/living/AppReleaseNotice";
import { Btn } from "../components/living/primitives";
import { LauncherWorkspace } from "../components/living/LauncherWorkspace";
import { launchFailure, LauncherTunnelAddress, LauncherTemporaryAddress, SiteStartControls, PIIK_TUNNEL_SERVER, namedPublicAddress, type PublicEntryDraft } from "../components/living/LauncherForm";
import type { TunnelAddress, TemporaryAddress } from "../native/temporary-address";
import { SiteManagement } from "../components/living/SiteManagement";
import type { SiteBookmark } from "../lib/site-address";
import { ChannelInlineConfirm } from "../channel/components/ChannelInlineConfirm";
import { ChannelSettingsDialog, ChannelSettingsError } from "../channel/components/ChannelSettingsDialog";
import { Glyph } from "../ui/icons";
import { useCopy } from "../ui/copy";
import { invalidSiteAddressMessage, publicSiteOrigin, siteEntryURL } from "../lib/site-address";
import type { AppMode } from "../lib/app-launch";
import "./launcher-design-preview.css";

type PreviewDestination = SiteBookmark & { invitation?: string };

/** Presentation sandbox: all site, approval and launch state is local to this preview. */
export function LauncherDesignPreview() {
  const { t } = useCopy();
  const samples: SiteBookmark[] = [
    { id: "weekend", name: t("client.launcher.preview.weekend"), origin: "https://weekend.example" },
    { id: "studio", name: t("client.launcher.preview.studio"), origin: "https://studio.example" },
    { id: "friends", name: t("client.launcher.preview.friends"), origin: "https://friends.example" },
  ];
  const sampleLAN = [
    { address: "192.168.1.24", name: "Wi-Fi" },
    { address: "192.168.50.12", name: t("client.launcher.preview.ethernet") },
  ];

  const query = new URLSearchParams(location.search);
  const app = query.has("app") ? <AppConnectionButton connected discovery={{
    connect: async () => `${query.get("app-origin") ?? location.origin}/app?site=${encodeURIComponent(location.origin)}`,
    health: async () => ({}), compatibilityIssue: () => null,
  }} /> : null;
  const [sites, setSites] = useState<SiteBookmark[]>(query.get("state") === "empty" ? [] : samples);
  const [siteState, setSiteState] = useState(query.get("state"));
  const ready = siteState === "ready";
  const [retryAt] = useState(() => performance.now() + 32_000);

  // A running site's temporary address in each of its states: `?state=ready&address=...`.
  const addressSamples: Record<string, TemporaryAddress> = {
    acquiring: { state: "acquiring", attempt: 1 },
    retrying: { state: "acquiring", attempt: 5, retryAt, manualRetryAt: retryAt - 22_000,
      lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "allocation-http-status", httpStatus: 429 } } },
    registration: { state: "acquiring", attempt: 2, retryAt, manualRetryAt: retryAt - 32_000,
      lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "awaiting-edge-registration" } } },
    published: { state: "published", origin: "https://weekend-couch-sample.trycloudflare.com", reachable: true },
    silent: { state: "published", origin: "https://weekend-couch-sample.trycloudflare.com", reachable: false },
    stopped: { state: "unavailable", reason: "tunnel-stopped" },
    unavailable: { state: "unavailable", reason: "tunnel-exited", status: 1, provider: { stage: "edge-registered" } },
  };
  const sampleAddress = addressSamples[query.get("address") ?? ""];
  // A tunnel node's address, alone or after the temporary one: `?state=ready&tunnel=...`.
  const server = "https://tunnel.example", tunnelURL = "https://k7qmvxrw3nfpld5s.tunnel.example";
  const tunnelSamples: Record<string, TunnelAddress> = {
    connecting: { server, state: "connecting" }, reconnecting: { server, state: "connecting", url: tunnelURL },
    active: { server, state: "active", url: tunnelURL }, offline: { server, state: "offline", url: tunnelURL },
    "different-channel": { server, state: "active", url: tunnelURL, check: "different_channel" },
    unverified: { server, state: "active", url: tunnelURL, check: "unverified" },
    revoked: { server, state: "offline" },
    unavailable: { server, state: "unavailable", url: tunnelURL, reason: "transport" },
    "join-key": { server, state: "unavailable", reason: "join_key" },
    superseded: { server, state: "unavailable", url: tunnelURL, reason: "superseded" },
    lapsed: { server, state: "unavailable", url: tunnelURL, reason: "credential" },
    "version-retired": { server, state: "unavailable", url: tunnelURL, reason: "version_retired" },
    retiring: { server, state: "retiring", url: tunnelURL, retiring: true },
    "retire-failed": { server, state: "unavailable", url: tunnelURL, retiring: true },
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
  const [approved, setApproved] = useState(() => query.get("state") === "empty" ? [] : ["https://weekend.example"]);
  const [startupSite, setStartupSite] = useState("");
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
  function openSite(_site: PreviewDestination) {
    setNotice(t("client.launcher.preview.siteOpened"));
  }
  const add = () => { setManagedOrigin(undefined); setDialog("add"); };
  const addressPanel = (sampleAddress || sampleTunnel) && <>
    {sampleAddress && <LauncherTemporaryAddress address={sampleAddress} onRetry={async () => {}} onReplace={async () => {}} onCancel={async () => {}} />}
    {sampleTunnel && <LauncherTunnelAddress tunnel={sampleTunnel} {...ready ? { onRetry: async () => {}, onRenew: async () => {} } : {}}
      onRetire={async () => {}} />}
  </>;
  const directory = (compact?: boolean) => <SiteManagement bookmarks={sites} sites={approved} initialOrigin={compact === undefined ? managedOrigin : undefined} adding={compact === undefined && dialog === "add"}
        sidebar={compact === undefined ? undefined : { compact, manage: origin => { setManagedOrigin(origin); setDialog("bookmarks"); }, managing: dialog === "bookmarks" ? managedOrigin : undefined }}
        onDone={compact === undefined ? () => setDialog(undefined) : undefined} startupSite={startupSite} ownedSites={[]} localSite={ready ? "http://127.0.0.1:8787" : undefined} publicAddress={addressPanel} busy={false}
        onApprove={async origin => setApproved(items => [...items, origin])}
        onRevoke={async origin => { setApproved(items => items.filter(item => item !== origin)); if (startupSite === origin) setStartupSite(""); }}
        onSave={async draft => { if (sites.some(site => site.id !== draft.id && site.origin === draft.origin)) throw new Error("bookmark_exists"); setSites(items => draft.id ? items.map(item => item.id === draft.id ? { ...draft, id: draft.id! } : item) : [...items, { ...draft, id: crypto.randomUUID() }]); }} onRemove={async id => setSites(items => items.filter(item => item.id !== id))} onOpen={origin => { setDialog(undefined); openSite({ id: origin, name: origin, origin }); }} />;
  return <div className="lr-app lr-launcher-page">
    <main><LauncherWorkspace header={{ appVersion: "3.0", appControl: app, diagnostics: false }}
      directory={directory}
      onAddBookmark={add}
      profile={{
        name: defaultProfile.name,
        avatar: defaultProfile.avatar,
        ready: true,
        busy: false,
        onSave: async update => {
          setDefaultProfile(previous => ({
            name: update.name !== undefined ? update.name : previous.name,
            avatar: update.avatar !== undefined ? update.avatar : previous.avatar,
          }));
        },
      }}
      ready={ready} onSettings={() => setDialog("settings")} footer={update}
      invitationForm={<>
        <form onSubmit={event => { event.preventDefault(); const url = siteEntryURL(address); setInvalid(!url); if (url) openSite({ id: "invitation", name: url.hostname, origin: url.origin, invitation: url.href }); }}>
          <label><span>{t("client.bookmarks.openInvitation")}</span><span className="lr-input"><Glyph name="link" size={21} /><input value={address} onChange={event => { setAddress(event.target.value); setInvalid(false); }} aria-label={t("client.bookmarks.invitationAddress")} placeholder={t("client.bookmarks.invitationAddress")} inputMode="url" autoCapitalize="none" spellCheck={false} aria-invalid={invalid} aria-describedby={invalid ? "ld-invite-hint" : undefined} /></span></label>
          <Btn icon="arrowRight" size="compact" type="submit" title="client.bookmarks.open" cap="client.bookmarks.open" />
        </form>
        {invalid && <p id="ld-invite-hint" role="alert">{t(invalidSiteAddressMessage(address))}</p>}
      </>}
      published={siteState === "configured" ? t("client.launcher.publishedExternal", { address: "piik.example" }) : undefined}
      localSiteAction={<div className="lr-launcher-host-actions">
        <Btn icon="sliders" quiet title="client.launch.change" cap="client.launch.change" onClick={() => { setConfirming(false); setDialog("host"); }} />
        {ready && <ChannelInlineConfirm icon="stop" quiet label={t("client.launch.stop")} question={t("client.launch.stopNote")}
          onConfirm={() => setSiteState("configured")} />}
        {!ready ? <Btn icon="arrowRight" tone="primary" title="client.launch.startAgain" cap="client.launch.startAgain" onClick={() => setSiteState("ready")} />
          : <Btn icon="arrowRight" tone="primary" title="client.connect.continue" cap="client.connect.continue" onClick={() => openSite({ id: "local", name: t("client.launcher.preview.myLivingRoom"), origin: "https://my-place.example" })} />}
      </div>}
      >{dialog !== "host" && <ChannelSettingsError error={failure} />}{addressPanel}
    </LauncherWorkspace>{notice && <output aria-live="polite">{notice}</output>}</main>
    <details className="ld-preview-tools"><summary>{t("client.launcher.preview.sampleStates")}</summary><div>{(["empty", "loaded", "ready"] as const).map(state => <Btn key={state} icon={state === "ready" ? "check" : state === "empty" ? "plus" : "star"} quiet size="dense" title={{ text: t(`client.launcher.preview.${state}`) }} cap={{ text: t(`client.launcher.preview.${state}`) }} onClick={() => { setSites(state === "empty" ? [] : samples); setApproved(state === "empty" ? [] : ["https://weekend.example"]); setSiteState(state === "loaded" ? "configured" : state); setNotice(""); }} />)}</div></details>
    {(dialog === "bookmarks" || dialog === "add") && directory()}
    {dialog === "settings" && <AppQuitSettings available={false} onClose={() => setDialog(undefined)}
      startup={{ value: startupSite, canStartOwned: ready, sites: approved, busy: false, onChange: setStartupSite }} />}
    {dialog === "host" && <ChannelSettingsDialog title={t(ready ? "client.launch.change" : "client.launch.room")} error={portFailed ? null : failure}
      onClose={() => setDialog(undefined)}>
      <form id="ld-host-form" className="c3-settings-panels lr-client-launch-panel" onSubmit={event => {
        event.preventDefault();
        const named = mode === "link" ? namedPublicAddress(publicEntry) : undefined;
        if (named !== undefined && !publicSiteOrigin(named)) { setPublicError(t("client.launch.invalidPublicAddress")); return; }
        if (ready) { setConfirming(true); return; }
        setSiteState("ready"); setDialog(undefined); setNotice(t("client.launcher.preview.siteReady"));
      }}>
        <SiteStartControls restart={ready ? { confirming, cancel: () => setConfirming(false), confirm: () => setDialog(undefined) } : undefined}
          form="ld-host-form" mode={mode} onModeChange={setMode} port={{ value: port, saved: savedPort, failed: portFailed, onChange: setPort }}
          retry={failure !== null}
          publicEntry={{ ...publicEntry, localAddress: `http://127.0.0.1:${port}`, error: publicError, onChange: next => { setPublicEntry(next); setPublicError(undefined); } }}
          lan={{ addresses: sampleLAN, selected: lanAddress, onChange: setLanAddress }} />
      </form>
    </ChannelSettingsDialog>}
  </div>;
}
