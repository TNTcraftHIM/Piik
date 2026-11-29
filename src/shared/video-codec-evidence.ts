export interface VideoCodecEvidence {
  codec: string | null;
  profile: string | null;
  parameters: string | null;
}

interface CodecParameterRule {
  profileKey: string | null;
  parameterKeys: readonly string[];
  validators: Readonly<Record<string, RegExp>>;
}

const VIDEO_CODEC_PARAMETER_RULES: Readonly<
  Record<string, CodecParameterRule>
> = {
  "video/h264": {
    profileKey: "profile-level-id",
    parameterKeys: ["packetization-mode", "level-asymmetry-allowed"],
    validators: {
      "profile-level-id": /^[0-9a-f]{6}$/,
      "packetization-mode": /^[0-2]$/,
      "level-asymmetry-allowed": /^[01]$/,
    },
  },
  "video/vp9": {
    profileKey: "profile-id",
    parameterKeys: ["max-fr", "max-fs"],
    validators: {
      "profile-id": /^[0-3]$/,
      "max-fr": /^[1-9][0-9]{0,9}$/,
      "max-fs": /^[1-9][0-9]{0,9}$/,
    },
  },
  "video/vp8": {
    profileKey: null,
    parameterKeys: ["max-fr", "max-fs"],
    validators: {
      "max-fr": /^[1-9][0-9]{0,9}$/,
      "max-fs": /^[1-9][0-9]{0,9}$/,
    },
  },
  "video/av1": {
    profileKey: "profile",
    parameterKeys: ["level-idx", "tier"],
    validators: {
      profile: /^[0-2]$/,
      "level-idx": /^(?:[0-9]|[12][0-9]|3[01])$/,
      tier: /^[01]$/,
    },
  },
};

const VIDEO_MIME_TYPE = /^video\/[A-Za-z0-9.+-]{1,32}$/i;

export function deriveVideoCodecEvidence(
  codec: string | null,
  rawParameters: string | null,
): VideoCodecEvidence {
  if (!codec || !VIDEO_MIME_TYPE.test(codec)) {
    return { codec: null, profile: null, parameters: null };
  }
  const rule = VIDEO_CODEC_PARAMETER_RULES[codec.toLowerCase()];
  if (!rule || !rawParameters || rawParameters.length > 2_048) {
    return { codec, profile: null, parameters: null };
  }

  const segments = rawParameters.split(";");
  if (segments.length > 32) {
    return { codec, profile: null, parameters: null };
  }
  const values = new Map<string, string>();
  const seenKeys = new Set<string>();
  for (const segment of segments) {
    const separator = segment.indexOf("=");
    if (separator < 1) {
      continue;
    }
    const key = segment.slice(0, separator).trim().toLowerCase();
    if (!Object.hasOwn(rule.validators, key)) {
      continue;
    }
    if (seenKeys.has(key)) {
      values.delete(key);
      continue;
    }
    seenKeys.add(key);
    const value = segment.slice(separator + 1).trim().toLowerCase();
    if (rule.validators[key]!.test(value)) {
      values.set(key, value);
    }
  }

  const profileValue = rule.profileKey
    ? values.get(rule.profileKey)
    : undefined;
  const parameters = rule.parameterKeys
    .flatMap((key) => {
      const value = values.get(key);
      return value ? [`${key}=${value}`] : [];
    })
    .join("; ");
  return {
    codec,
    profile:
      rule.profileKey && profileValue
        ? `${rule.profileKey}=${profileValue}`
        : null,
    parameters: parameters || null,
  };
}
