export type NatTraversalPath = "unknown" | "ordinary" | "predicted";
export type CandidateSignalOrigin = "end" | "ordinary";

export function candidateSignalOrigin(
  candidate: string | null,
): CandidateSignalOrigin {
  if (candidate === null || candidate.trim() === "") {
    return "end";
  }
  return "ordinary";
}
