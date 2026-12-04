import { describe, expect, it } from "vitest";
import {
  InvalidInputError,
  isValidTweetId,
  parseTweetId,
  sanitizeTweetIdBatch,
} from "../validation";

describe("Tweet ID and URL security validation", () => {
  it("accepts valid raw 15-22 digit Tweet IDs and standard x.com / twitter.com URLs", () => {
    expect(parseTweetId("2126661354790785099")).toBe("2126661354790785099");
    expect(
      parseTweetId("https://x.com/leaf_sanren/status/2126661354790785099?s=20")
    ).toBe("2126661354790785099");
    expect(
      parseTweetId("https://twitter.com/momo_peggy/status/2127708844856119522")
    ).toBe("2127708844856119522");
    expect(
      parseTweetId("https://mobile.x.com/i/web/status/2127708844856119522")
    ).toBe("2127708844856119522");
    expect(
      parseTweetId("https://www.x.com/i/status/2126661354790785099")
    ).toBe("2126661354790785099");
  });

  it("blocks SSRF hosts, credential spoofing, non-http protocols, and path traversal", () => {
    const maliciousInputs = [
      "http://127.0.0.1:3000/i/status/2126661354790785099",
      "http://169.254.169.254/latest/meta-data/",
      "https://evil.com/user/status/2126661354790785099",
      "https://x.com.evil.com/user/status/2126661354790785099",
      "https://x.com@evil.com/user/status/2126661354790785099",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://x.com/user/status/2126661354790785099/../../admin",
      "https://x.com/user/status/%2e%2e/2126661354790785099",
      "12345",
      "12345678901234567890123",
      "2126661354790785099\nX-Injected: true",
      "",
    ];

    for (const input of maliciousInputs) {
      expect(() => parseTweetId(input), `Should reject: ${input}`).toThrow(
        InvalidInputError
      );
    }
  });

  it("sanitizes batch tweet IDs by dropping invalid entries, deduplicating, and capping", () => {
    const ids = sanitizeTweetIdBatch([
      "2126661354790785099",
      "2126661354790785099",
      "../etc/passwd",
      "123",
      "2127708844856119522",
      42,
      null,
    ]);

    expect(ids).toEqual(["2126661354790785099", "2127708844856119522"]);
    expect(isValidTweetId("2126661354790785099")).toBe(true);
    expect(isValidTweetId("abc")).toBe(false);
  });
});
