import { memberName } from "../member-name";
import type { ChannelUser } from "../protocol";
import type { Copy } from "../../ui/copy";

export function defaultRoomName(self: ChannelUser, t: Copy["t"]): string {
  return t("room.create.defaultName", { name: memberName(self.id, self.name) });
}
