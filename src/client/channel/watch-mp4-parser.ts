import type { ISOFile } from "mp4box";

/** Phones, cameras and recorders name some boxes outside ASCII, such as `©xyz` for the place of a clip. Players skip those, and so does this parser. */
export function createWatchMp4Parser(mp4box: Pick<typeof import("mp4box"), "createFile">): ISOFile {
  return mp4box.createFile(false, undefined, { allowInvalidBoxTypes: true });
}
