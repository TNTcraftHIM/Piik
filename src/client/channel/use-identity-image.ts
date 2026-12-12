import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { openIdentityImage } from "./identity-image";

type ImageEdit = { status: "loading" | "failed" } | { status: "ready"; image: HTMLImageElement };

/** One selection owns the decoded source until it is applied, replaced or dismissed. */
export function useIdentityImage(onBusyChange: (busy: boolean) => void) {
  const request = useRef<AbortController | null>(null);
  const [edit, setEdit] = useState<ImageEdit | null>(null);
  const retire = useCallback(() => {
    if (!request.current) return;
    request.current.abort();
    request.current = null;
    onBusyChange(false);
  }, [onBusyChange]);
  useLayoutEffect(() => retire, [retire]);

  function cancel() {
    retire();
    setEdit(null);
  }

  async function open(file: File) {
    request.current?.abort();
    const controller = request.current = new AbortController();
    onBusyChange(true);
    setEdit({ status: "loading" });
    try {
      const image = await openIdentityImage(file, controller.signal);
      if (!controller.signal.aborted) setEdit({ status: "ready", image });
    } catch {
      if (!controller.signal.aborted) setEdit({ status: "failed" });
    }
  }

  return { edit, open, cancel };
}
