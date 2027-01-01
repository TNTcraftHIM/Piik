import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ChannelStageSource } from "./ChannelStage";
import { canEnterPictureInPicture, retainPictureInPicture } from "../../components/living/use-picture-in-picture";

type Source = Exclude<ChannelStageSource, { kind: "waiting" }>;

/** A sharer who changes the source ends the old one first. A share that ended for good would leave its window empty over
    the viewer's other work. */
const SUCCESSOR_WAIT_MS = 5000;

export function useStagePicture(stage: RefObject<HTMLElement | null>, sources: ChannelStageSource[]) {
  const current = useRef(sources);
  const hasSources = sources.length > 0;
  const sync = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const root = stage.current;
    if (!root) return;
    let owner: { source: Pick<Source, "kind" | "id" | "roomId">; video: HTMLVideoElement; release: () => void } | undefined;
    let pending: Pick<Source, "kind" | "id"> | undefined;
    let attempt: HTMLVideoElement | undefined;
    let ending: ReturnType<typeof setTimeout> | undefined;
    function keep() {
      clearTimeout(ending);
      ending = undefined;
    }
    function clear() {
      keep();
      if (owner) {
        owner.release();
        owner.video.removeEventListener("leavepictureinpicture", left);
      }
      owner = undefined;
      pending = undefined;
      attempt = undefined;
    }
    function left(event: Event) {
      if (event.target === owner?.video) clear();
    }
    function entered(event: Event) {
      const video = event.target as HTMLVideoElement;
      const id = video.closest<HTMLElement>("[data-source-id]")?.dataset.sourceId;
      const source = current.current.find((s): s is Source => s.kind !== "waiting" && s.id === id && !!s.pictureAdmitted);
      if (!source) return;
      clear();
      owner = { source: { kind: source.kind, id: source.id, roomId: source.roomId }, video, release: retainPictureInPicture(video) };
      video.addEventListener("leavepictureinpicture", left);
    }
    function cancel() {
      if (owner && owner.video.ownerDocument.pictureInPictureElement === owner.video)
        void owner.video.ownerDocument.exitPictureInPicture().catch(() => {});
      clear();
    }
    function update() {
      if (!owner || owner.video.ownerDocument.pictureInPictureElement !== owner.video) return;
      const prior = pending ?? owner.source;
      const admitted = current.current.filter((s): s is Source => s.kind !== "waiting" && !!s.pictureAdmitted && s.roomId === owner?.source.roomId);
      const same = admitted.find(s => s.kind === prior.kind && s.id === prior.id);
      // Until this viewer joins the pending successor, the room names the source still in the picture.
      const named = [prior, owner.source];
      const successor = admitted.find(s => named.some(source => s.predecessor?.kind === source.kind && s.predecessor.id === source.id));
      if (successor) pending = { kind: successor.kind, id: successor.id };
      const next = successor ?? (pending ? same : undefined);
      if (!next && !(same?.owned || same?.subscribed)) {
        const waiting = current.current.find((s): s is Exclude<ChannelStageSource, Source> => s.kind === "waiting" && s.id === prior.id && s.roomId === owner?.source.roomId);
        if (!waiting) cancel();
        else if (waiting.recovering) keep();
        else ending ??= setTimeout(cancel, SUCCESSOR_WAIT_MS);
        return;
      }
      keep();
      // A screen can change inputs and a watch can change routes without changing its ID.
      const target = next ?? same;
      if (!target || !(target.owned || target.subscribed)) return;
      const tile = root?.querySelector<HTMLElement>(`[data-source-id="${CSS.escape(target.id)}"]`);
      const video = target.kind === "watch" ? target.player?.video : tile?.querySelector<HTMLVideoElement>('video[data-selected="true"]');
      if (!video || !tile?.contains(video) || video === owner.video || attempt === video) return;
      const presented = target.kind === "watch" ? !!target.player?.hasPresentedFrame : video.dataset.composited === "true";
      if (!canEnterPictureInPicture(video, presented)) return;
      attempt = video;
      void video.requestPictureInPicture().catch(() => { if (attempt === video) attempt = undefined; });
    }
    sync.current = update;
    root.addEventListener("enterpictureinpicture", entered, true);
    root.addEventListener("loadeddata", update, true);
    root.addEventListener("resize", update, true);
    const observer = new MutationObserver(update);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-selected", "data-composited"] });
    return () => {
      observer.disconnect();
      root.removeEventListener("enterpictureinpicture", entered, true);
      root.removeEventListener("loadeddata", update, true);
      root.removeEventListener("resize", update, true);
      sync.current = () => {};
      cancel();
    };
  }, [stage, hasSources]);
  useLayoutEffect(() => { current.current = sources; sync.current(); }, [sources]);
}
