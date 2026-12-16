import { Component, Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { ChannelAction } from "./ChannelAction";
import { downloadBlob } from "../../lib/download";
import { DisclosureSummary } from "../../components/living/primitives";
import "./channel-invite-qr-code.css";

const QRCodeSVG = lazy(() => import("qrcode.react").then(module => ({ default: module.QRCodeSVG })));

class InvitationCode extends Component<{ value: string; label: string; failure: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p role="alert">{this.props.failure}</p>
      : <Suspense fallback={null}><QRCodeSVG data-invitation-code value={this.props.value} size={256} level="M" marginSize={4} title={this.props.label} />{this.props.children}</Suspense>;
  }
}

/** Each invitation owner supplies its exact URL, including the complete fragment. */
export function ChannelInviteQrCode({ url, group, disabled = false, label }: {
  url: string; group: string; disabled?: boolean; label: string;
}) {
  const { t } = useCopy();
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    setSaveFailed(false);
    if (!url || disabled) setOpen(false);
  }, [url, disabled]);
  const save = async () => {
    const svg = panel.current?.querySelector("svg[data-invitation-code]");
    if (!(svg instanceof SVGSVGElement)) return;
    setSaving(true); setSaveFailed(false);
    const imageSvg = svg.cloneNode(true) as SVGSVGElement;
    const edge = svg.viewBox.baseVal.width * 8;
    imageSvg.setAttribute("width", String(edge)); imageSvg.setAttribute("height", String(edge));
    const imageURL = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(imageSvg)], { type: "image/svg+xml" }));
    try {
      const image = new Image(); image.src = imageURL;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = edge;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("image_unavailable");
      context.imageSmoothingEnabled = false;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("image_unavailable")), "image/png"));
      downloadBlob(png, "piik-invitation.png");
    } catch {
      if (panel.current?.querySelector("svg[data-invitation-code]") === svg) setSaveFailed(true);
    } finally { URL.revokeObjectURL(imageURL); setSaving(false); }
  };
  const content = open && url && <>
    <InvitationCode key={url} value={url} label={label} failure={t("channel.inviteQrCode.generationFailed")}>
      <footer><ChannelAction icon="save" label={t("channel.inviteQrCode.saveImage")} busy={saving} onClick={() => { void save(); }} /></footer>
    </InvitationCode>
    {saveFailed && <p className="c3-settings-error" role="alert">{t("channel.inviteQrCode.saveFailed")}</p>}
  </>;
  return <details name={group} className="c3-invite-qr-details" open={open}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <DisclosureSummary aria-label={label} aria-disabled={!url || disabled || undefined}
      onClick={event => { if (!url || disabled) event.preventDefault(); }}>{label}</DisclosureSummary>
    <div ref={panel} className="c3-invite-qr-content">{content}</div>
  </details>;
}
