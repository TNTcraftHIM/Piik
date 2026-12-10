import { useEffect, useState, type ReactNode } from "react";
import { AudioVolumeMenu } from "../../components/living/AudioVolumeMenu";
import { PawnSvg, type PawnVoice } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { Btn } from "../../components/living/primitives";
import { joinSentences, useCopy, type Copy } from "../../ui/copy";
import { ChannelImageDialog } from "./ChannelImageDialog";
import { Tooltip } from "../../components/living/Tooltip";
import { Glyph, type GlyphName } from "../../ui/icons";
import { participantViewingLabel, viewingAppearance, type AudiencePerson, type ParticipantActivity, type ParticipantViewing } from "../presentation";
import type { ChannelController } from "../types";
import "./channel-activity-indicators.css";

type PersonActivity = Partial<ParticipantActivity> & { voice?: PawnVoice };
type VoicePlaybackControls = Pick<ChannelController, "voicePlaybackByUser" | "setVoiceVolume" | "setVoiceMuted">;

const fileBadges = {
  sending: { icon: "fileUp", label: "channel.roomParticipants.sendingFiles" },
  receiving: { icon: "fileDown", label: "channel.roomParticipants.receivingFiles" },
  both: { icon: "fileTransfer", label: "channel.roomParticipants.sendingAndReceivingFiles" },
} as const;

export function personVoiceLabel(voice: PawnVoice, { t, lang }: Copy) {
  const parts = [t("voice.details.joined"), t(voice.microphone ? "voice.microphoneActive" : "voice.microphoneInactive")];
  if (voice.deafened) parts.push(t("voice.listeningPaused"));
  return joinSentences(lang, parts);
}

interface ActivityBadge {
  icon: GlyphName;
  label: string;
  viewing?: ParticipantViewing;
  status?: GlyphName;
}

/** Room activity in display order. The couch wears the first badge after the headset. */
export function personActivityBadges({ voice, controlling, sharing, viewing, failedPictures, sendingFiles, receivingFiles }: PersonActivity, copy: Copy) {
  const { t } = copy;
  const badges: ActivityBadge[] = [];
  if (voice) badges.push({
    icon: voice.deafened ? "headphonesOff" : voice.microphone ? "microphone" : "microphoneOff",
    label: personVoiceLabel(voice, copy),
  });
  if (controlling) badges.push({ icon: "mouse", label: t("remote.participant.control") });
  if (sharing) badges.push({ icon: "cast", label: t("channel.roomParticipants.sharing") });
  const file = sendingFiles && receivingFiles ? fileBadges.both : sendingFiles ? fileBadges.sending : receivingFiles ? fileBadges.receiving : undefined;
  if (file) badges.push({ icon: file.icon, label: t(file.label) });
  if (viewing && viewing !== "failed") {
    const appearance = viewingAppearance[viewing];
    const status = viewing === "preparing" ? appearance.icon : undefined;
    badges.push({ icon: status ? "eye" : appearance.icon, label: participantViewingLabel(viewing, t), viewing, status });
  }
  if (viewing === "failed" || failedPictures?.length) {
    const alert = viewingAppearance.failed.icon;
    const label = failedPictures?.length ? joinSentences(copy.lang, failedPictures.map(picture => t("screen.namedPictureFailed", picture)))
      : participantViewingLabel("failed", t);
    badges.push({ icon: viewing === "failed" ? "eye" : alert, status: viewing === "failed" ? alert : undefined, viewing: "failed", label });
  }
  return badges;
}

export function ViewingGlyph({ state, size }: { state: AudiencePerson["state"]; size: number }) {
  return <Glyph name={state === "notWatching" ? "eyeOff" : viewingAppearance[state].icon} size={size}
    className={state === "preparing" ? "lr-spin" : undefined} />;
}

export function ChannelActivityIndicators(activity: PersonActivity) {
  const copy = useCopy();
  const badges = personActivityBadges(activity, copy);
  if (!badges.length) return null;
  const labels = badges.map(badge => badge.label);
  return <Tooltip toggleOnClick text={labels.join("\n")}>
    <button type="button" className="c3-participant-status" aria-label={joinSentences(copy.lang, labels)}>
      <span className="c3-participant-activity" aria-hidden="true">
        {badges.map(({ icon, viewing, status }) => <span key={viewing ?? icon} data-viewing={viewing}>
          <Glyph name={icon} size={14} />
          {status && viewing && <ViewingGlyph state={viewing} size={10} />}
        </span>)}
      </span>
    </button>
  </Tooltip>;
}

export function ChannelUser({ id, name, avatar, self, owner, online, roomActivity, description, voicePlayback, actions, onPreviewAvatar }: {
  id: string; name: string; self: boolean; owner: boolean; online: boolean;
  roomActivity?: PersonActivity; description?: string;
  avatar?: string; voicePlayback?: VoicePlaybackControls; actions?: ReactNode; onPreviewAvatar?: () => void;
}) {
  const { t } = useCopy();
  const [preview, setPreview] = useState(false);
  useEffect(() => { if (!avatar) setPreview(false); }, [avatar]);
  const previewLabel = t("channel.user.viewAvatar", { name });
  const listen = self ? undefined : voicePlayback;
  const { volume, muted } = listen?.voicePlaybackByUser.get(id) ?? { volume: 1, muted: false };
  const pawn = <PawnSvg centered color={participantColor(id)} identity={id} avatar={avatar} host={owner} voice={roomActivity?.voice} collaboration={roomActivity?.controlling} />;
  return <div className={`c3-user${online ? "" : " is-offline"}`} data-user-id={id}>
    <div className="c3-person">
      <div className="c3-person-identity">
        {avatar ? <Tooltip text={previewLabel}><button type="button" className="c3-avatar-preview" aria-haspopup="dialog"
          aria-label={previewLabel} onClick={() => onPreviewAvatar ? onPreviewAvatar() : setPreview(true)}>{pawn}</button></Tooltip> : pawn}
        <div className="c3-person-copy">
          <strong><Tooltip overflow={{ text: name, selector: ".c3-person-name" }}><span className="c3-person-name">{name}</span></Tooltip>{self && <span className="c3-you">{t("channel.user.you")}</span>}</strong>
          {(description || owner) && <small>{description || t("channel.user.roomOwner")}</small>}
        </div>
      </div>
      {(roomActivity || listen || actions) && <div className="c3-person-actions">
        {roomActivity && <ChannelActivityIndicators {...roomActivity} />}
        {listen && <AudioVolumeMenu volume={volume} onVolume={value => listen.setVoiceVolume(id, value)} label="voice.personVolume" heading={name}>
          <Btn icon={muted ? "speakerOff" : "speaker"} size="dense" quiet title="voice.listenPerson"
            pressed={!muted} onClick={() => listen.setVoiceMuted(id, !muted)} />
        </AudioVolumeMenu>}
        {actions}
      </div>}
    </div>
    {preview && avatar && <ChannelImageDialog src={avatar} name={t("channel.user.avatar", { name })} onClose={() => setPreview(false)} />}
  </div>;
}
