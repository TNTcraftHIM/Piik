export function deliveryEffect(metadata, payload) {
  const effect = JSON.parse(metadata);
  if (payload !== undefined) {
    if ("bytes" in effect) effect.bytes = payload;
    else effect.result.bytes = payload;
  }
  return effect;
}

export function deliveryReply(metadata, frames) {
  const effect = JSON.parse(metadata);
  effect.frames = frames;
  return effect;
}
