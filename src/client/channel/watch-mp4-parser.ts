import type { ISOFile } from "mp4box";

/** QuickTime metadata such as ©xyz can contain non-ASCII box names in a valid recording. */
export function createWatchMp4Parser(mp4box: Pick<typeof import("mp4box"), "createFile">): ISOFile {
  return mp4box.createFile(false, undefined, { allowInvalidBoxTypes: true });
}
