/** A file let go where nothing takes it would be opened by the browser, over the room. */
export function refuseStrayFiles(page: Window): void {
  for (const type of ["dragover", "drop"] as const) page.addEventListener(type, event => {
    if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "none";
  });
}
