import { describe, expect, it } from "vitest";

import { candidateSignalOrigin } from "../src/shared/nat-candidate.ts";

describe("NAT candidate diagnostics", () => {
  it("classifies candidate signals without retaining endpoint data", () => {
    expect(candidateSignalOrigin(null)).toBe("end");
    expect(candidateSignalOrigin(" ")).toBe("end");
    expect(
      candidateSignalOrigin(
        "candidate:base 1 udp 1 203.0.113.1 50000 typ srflx",
      ),
    ).toBe("ordinary");
  });
});
