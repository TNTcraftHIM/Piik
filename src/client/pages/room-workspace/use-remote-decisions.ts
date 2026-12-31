import { useCallback, useMemo, useState } from "react";
import { remoteDecisionErrorKey, type HostRemoteRequestDecisions } from "../../components/living/HostRemoteControl";
import type { ChannelController } from "../../channel/types";
import type { CopyKey } from "../../ui/copy";
import { useKeyedSettingsAction } from "../../ui/use-settings-action";

const requestKey = (publicationId: string, requestId: string) => `${publicationId}:${requestId}`;

/** The answers to remote-control requests, for the request notices and each share's panel. A failure stays with its
    request, whose id is never used again. */
export function useRemoteDecisions({ remoteControls, pending, inputDecide }: Pick<ChannelController, "remoteControls" | "pending" | "inputDecide">) {
  const requests = useMemo(() => Array.from(remoteControls).flatMap(([publicationId, remote]) =>
    remote.requests.map(request => ({ id: requestKey(publicationId, request.id) }))), [remoteControls]);
  const { errors, run } = useKeyedSettingsAction("remote-requests", requests);
  // Session knows that an answer is being sent. Which one it is, for the button that shows it, is known only here.
  const [answers, setAnswers] = useState<ReadonlyMap<string, boolean>>(new Map());

  const decide = useCallback(async (publicationId: string, requestId: string, allow: boolean): Promise<boolean> => {
    const key = requestKey(publicationId, requestId);
    let answered = false;
    setAnswers(current => new Map(current).set(key, allow));
    await run(key, async () => {
      await inputDecide(publicationId, requestId, allow);
      answered = true;
    });
    setAnswers(current => new Map([...current].filter(([id]) => id !== key)));
    return answered;
  }, [inputDecide, run]);

  const errorFor = (publicationId: string, requestId: string): CopyKey | undefined => {
    const failure = errors.get(requestKey(publicationId, requestId));
    return failure && remoteDecisionErrorKey(failure.code, remoteControls.get(publicationId)?.platform);
  };
  /** The answer being sent, when it was given here. */
  const answering = (publicationId: string, requestId: string) => answers.get(requestKey(publicationId, requestId));
  const isPending = (publicationId: string, requestId: string) =>
    pending.has(`input:${requestKey(publicationId, requestId)}`) || answering(publicationId, requestId) !== undefined;
  const forPublication = (publicationId: string): HostRemoteRequestDecisions => ({
    decide: async (requestId, allow) => { await decide(publicationId, requestId, allow); },
    errorFor: requestId => errorFor(publicationId, requestId),
    isPending: requestId => isPending(publicationId, requestId),
  });
  return { decide, errorFor, isPending, answering, forPublication };
}

export type RemoteDecisions = ReturnType<typeof useRemoteDecisions>;
