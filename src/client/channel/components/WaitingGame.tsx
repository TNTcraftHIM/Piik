import { lazy, Suspense, useCallback, useState } from "react";
import { Btn } from "../../components/living/primitives";

const CouchJump = lazy(() => import("./CouchJump"));

/** The picture owns admission. Unmounting this control also ends its round. */
export function WaitingGame({ canStart = true }: { canStart?: boolean }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return open ? <Suspense fallback={null}><CouchJump onClose={close} /></Suspense>
    : canStart && <Btn icon="gamepad" size="compact" quiet title="waitingGame.play" cap="waitingGame.play" onClick={() => setOpen(true)} />;
}
