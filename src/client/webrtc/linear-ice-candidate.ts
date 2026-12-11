import { parse } from "sdp-transform";

/** One physical pair has one finite opportunity; ordinary ICE stays unfiltered. */
export class LinearCandidateAdmission {
  private readonly tuples = new Set<string>();
  admit(connection: RTCPeerConnection, candidate: RTCIceCandidateInit): boolean {
    if (["connected", "failed", "closed"].includes(connection.connectionState)
      || ["connected", "completed", "failed", "closed"].includes(connection.iceConnectionState)) return false;
    const tuple = linearCandidateTuple(candidate);
    if (!tuple || !currentCandidateGeneration(connection, candidate)) return false;
    if (this.tuples.has(tuple)) return false;
    if (this.tuples.size >= 16) return false;
    this.tuples.add(tuple); // A rejected API attempt still spent this target opportunity.
    return true;
  }
}

export function linearCandidateTuple(candidate: RTCIceCandidateInit): string | null {
  if (!candidate.candidate?.trim() || !candidate.usernameFragment?.trim()) return null;
  try {
    const parsed = parse("m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=" + candidate.candidate + "\r\n").media[0]?.candidates?.[0];
    if (!parsed || parsed.transport.toLowerCase() !== "udp" || parsed.component !== 1 || parsed.type !== "srflx"
      || parsed.port < 1024 || parsed.port > 65535 || !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.ip)) return null;
    return JSON.stringify([parsed.transport.toLowerCase(), parsed.ip, parsed.port]);
  } catch { return null; }
}

export function currentCandidateGeneration(connection: RTCPeerConnection, candidate: RTCIceCandidateInit, side: "localDescription" | "remoteDescription" = "remoteDescription"): boolean {
  const description = connection[side];
  return !!candidate.usernameFragment && candidateGeneration(description, candidate) === candidate.usernameFragment;
}

export function sdpGeneration(description: { sdp: string } | null): string | undefined {
  if (!description?.sdp) return undefined;
  try {
    const session = parse(description.sdp);
    return session.media[0]?.iceUfrag ?? session.iceUfrag;
  } catch { return undefined; }
}

export function candidateGeneration(description: { sdp: string } | null, candidate: RTCIceCandidateInit): string | undefined {
  if (!description?.sdp) return undefined;
  try {
    const session = parse(description.sdp);
    const media = candidate.sdpMid != null ? session.media.find(media => String(media.mid) === candidate.sdpMid)
      : candidate.sdpMLineIndex != null ? session.media[candidate.sdpMLineIndex] : undefined;
    if (!media) return undefined;
    const bundle = session.groups?.find(group => group.type === "BUNDLE" && String(group.mids).split(" ").includes(String(media.mid)));
    const tag = bundle && session.media.find(section => String(section.mid) === String(bundle.mids).split(" ")[0]);
    return media.iceUfrag ?? session.iceUfrag ?? (tag ? tag.iceUfrag : undefined);
  } catch { return undefined; }
}
