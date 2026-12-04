import { afterEach, describe, expect, it, vi } from "vitest";
import { isAllowedOrigin, isLoopbackOrigin } from "../cors";
import { SqliteStorage } from "../db";
import {
  buildIpQuotaKey,
  extractClientIp,
  getTrustedProxyHeader,
  isOwnerBypass,
  isOwnerBypassToken,
  normalizeIp,
  reserveAnonymousQuota,
} from "../ratelimit";
import {
  ALLOWED_UPSTREAM_HOSTS,
  isAllowedUpstreamUrl,
  proxyFetch,
  UpstreamHostNotAllowedError,
} from "../http";

describe("Daily 5-article rate limit, IP normalization, and owner bypass", () => {
  let storage: SqliteStorage | null = null;

  afterEach(async () => {
    if (storage) {
      await storage.close();
      storage = null;
    }
  });

  it("enforces daily 5 cache-miss quota per normalized IP regardless of device ID and blocks the 6th", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");

    for (let i = 1; i <= 5; i += 1) {
      const res = await reserveAnonymousQuota({
        storage,
        ip: "::ffff:203.0.113.10",
        ownerToken: null,
        expectedOwnerToken: "secret-owner-token",
        dailyLimit: 5,
        globalLimit: 100,
        now,
      });
      expect(res.allowed).toBe(true);
      expect(res.quota.charged).toBe(true);
      expect(res.quota.remaining).toBe(5 - i);
    }

    // Same IP in plain IPv4 form hits the same bucket and is blocked
    const sixth = await reserveAnonymousQuota({
      storage,
      ip: "203.0.113.10",
      ownerToken: null,
      expectedOwnerToken: "secret-owner-token",
      dailyLimit: 5,
      globalLimit: 100,
      now,
    });
    expect(sixth.allowed).toBe(false);
    expect(sixth.reason).toBe("IP_LIMIT_EXCEEDED");
    expect(sixth.quota.remaining).toBe(0);

    // Next UTC day resets cleanly
    const nextDay = await reserveAnonymousQuota({
      storage,
      ip: "203.0.113.10",
      ownerToken: null,
      expectedOwnerToken: "secret-owner-token",
      dailyLimit: 5,
      globalLimit: 100,
      now: new Date("2026-12-04T00:01:00Z"),
    });
    expect(nextDay.allowed).toBe(true);
    expect(nextDay.quota.remaining).toBe(4);
  });

  it("bypasses daily quota only when x-owner-token matches OWNER_BYPASS_TOKEN in constant time", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");

    // Exhaust regular quota first
    for (let i = 0; i < 5; i += 1) {
      await reserveAnonymousQuota({
        storage,
        ip: "127.0.0.1",
        ownerToken: null,
        expectedOwnerToken: "my-real-owner-secret",
        dailyLimit: 5,
        globalLimit: 100,
        now,
      });
    }

    // Wrong token is still blocked
    const wrongToken = await reserveAnonymousQuota({
      storage,
      ip: "127.0.0.1",
      ownerToken: "wrong-token",
      expectedOwnerToken: "my-real-owner-secret",
      dailyLimit: 5,
      globalLimit: 100,
      now,
    });
    expect(wrongToken.allowed).toBe(false);
    expect(wrongToken.quota.bypassed).toBe(false);

    // Valid owner token bypasses cleanly and does not charge
    const ownerRes = await reserveAnonymousQuota({
      storage,
      ip: "127.0.0.1",
      ownerToken: "my-real-owner-secret",
      expectedOwnerToken: "my-real-owner-secret",
      dailyLimit: 5,
      globalLimit: 100,
      now,
    });
    expect(ownerRes.allowed).toBe(true);
    expect(ownerRes.quota.bypassed).toBe(true);
    expect(ownerRes.quota.charged).toBe(false);

    // Edge cases for isOwnerBypass / isOwnerBypassToken
    expect(isOwnerBypass("", "")).toBe(false);
    expect(isOwnerBypass("   ", "   ")).toBe(false);
    expect(isOwnerBypass(null, "secret")).toBe(false);
    expect(isOwnerBypass(undefined, "secret")).toBe(false);
    expect(isOwnerBypass("secret", "")).toBe(false);
    expect(isOwnerBypass("secret", "   ")).toBe(false);
    expect(isOwnerBypass("abc", "abcd")).toBe(false);
    expect(isOwnerBypass("abcd", "abc")).toBe(false);
    expect(isOwnerBypass("abx", "abc")).toBe(false);
    expect(isOwnerBypass("abc", "abc")).toBe(true);
    expect(isOwnerBypassToken("  abc  ", "abc")).toBe(true);
  });

  it("normalizes equivalent IPv6 and IPv4-mapped IPv6 forms into the exact same quota bucket", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");

    // RFC 5952 canonicalization + IPv4-mapped unwrapping
    expect(normalizeIp("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeIp("2001:0db8:0000::1")).toBe("2001:db8::1");
    expect(normalizeIp("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(normalizeIp("[2001:0DB8:0000:0000:0000:0000:0000:0001]:443")).toBe(
      "2001:db8::1"
    );
    expect(normalizeIp("2001:db8:0:1:1:1:1:1")).toBe("2001:db8:0:1:1:1:1:1");
    expect(normalizeIp("2001:db8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1");
    expect(normalizeIp("2001:0:0:1:0:0:0:1")).toBe("2001:0:0:1::1");
    expect(normalizeIp("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(normalizeIp("[::1]:3000")).toBe("::1");

    // IPv4-mapped IPv6 (dotted-decimal & hex forms) unwrap to canonical IPv4
    expect(normalizeIp("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(normalizeIp("0:0:0:0:0:ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(normalizeIp("::ffff:c000:0201")).toBe("192.0.2.1");
    expect(normalizeIp("0000:0000:0000:0000:0000:FFFF:C000:0201")).toBe("192.0.2.1");
    expect(normalizeIp("[::ffff:192.0.2.1]:8080")).toBe("192.0.2.1");
    expect(normalizeIp("192.0.2.1:54321")).toBe("192.0.2.1");

    // Invalid formats rejected
    expect(normalizeIp("not-an-ip")).toBeNull();
    expect(normalizeIp("010.0.0.1")).toBeNull();
    expect(normalizeIp("192.0.2.1:99999")).toBeNull();
    expect(normalizeIp("[2001:db8::1]:99999")).toBeNull();
    expect(normalizeIp("[192.0.2.1]")).toBeNull();
    expect(normalizeIp("1:2:3:4:5:6:7::8")).toBeNull();

    // Equivalent IPv6 representations share the exact same quota bucket key & counter
    expect(buildIpQuotaKey("2001:db8::1")).toBe(
      buildIpQuotaKey("2001:0db8:0000::1")
    );
    expect(buildIpQuotaKey("2001:db8::1")).toBe(
      buildIpQuotaKey("2001:DB8:0:0:0:0:0:1")
    );
    expect(buildIpQuotaKey("::ffff:192.0.2.1")).toBe(
      buildIpQuotaKey("192.0.2.1")
    );
    expect(buildIpQuotaKey("::ffff:c000:0201")).toBe(
      buildIpQuotaKey("192.0.2.1")
    );

    const ipv6Variants = [
      "2001:db8::1",
      "2001:0db8:0000::1",
      "2001:DB8:0:0:0:0:0:1",
      "[2001:db8::1]:443",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
    ];
    for (let i = 0; i < ipv6Variants.length; i += 1) {
      const res = await reserveAnonymousQuota({
        storage,
        ip: ipv6Variants[i],
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        globalHardLimit: 150,
        now,
      });
      expect(res.allowed).toBe(true);
      expect(res.quota.remaining).toBe(4 - i);
    }

    // 6th call with another equivalent IPv6 form is blocked
    const blockedV6 = await reserveAnonymousQuota({
      storage,
      ip: "2001:0DB8::0001",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      globalHardLimit: 150,
      now,
    });
    expect(blockedV6.allowed).toBe(false);
    expect(blockedV6.reason).toBe("IP_LIMIT_EXCEEDED");

    // ::ffff:192.0.2.1 and 192.0.2.1 share the exact same bucket
    for (const v4Form of [
      "::ffff:192.0.2.1",
      "0:0:0:0:0:ffff:192.0.2.1",
      "::ffff:c000:0201",
      "192.0.2.1",
      "192.0.2.1:12345",
    ]) {
      const res = await reserveAnonymousQuota({
        storage,
        ip: v4Form,
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        globalHardLimit: 150,
        now,
      });
      expect(res.allowed).toBe(true);
    }
    const blockedV4 = await reserveAnonymousQuota({
      storage,
      ip: "192.0.2.1",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      globalHardLimit: 150,
      now,
    });
    expect(blockedV4.allowed).toBe(false);
    expect(blockedV4.reason).toBe("IP_LIMIT_EXCEEDED");
  });

  it("enforces single TRUSTED_PROXY_HEADER, rejects short XFF chains without falling back to parts[0], and respects TRUST_PROXY=false", () => {
    expect(getTrustedProxyHeader(undefined)).toBe("none");
    expect(getTrustedProxyHeader("")).toBe("none");
    expect(getTrustedProxyHeader("  CF-Connecting-IP  ")).toBe("cf-connecting-ip");
    expect(getTrustedProxyHeader(" X-Real-IP ")).toBe("x-real-ip");
    expect(getTrustedProxyHeader("X-Forwarded-For")).toBe("x-forwarded-for");
    expect(getTrustedProxyHeader("x-unknown-header")).toBe("none");

    const allProxyHeaders = new Headers({
      "cf-connecting-ip": "198.51.100.7",
      "x-real-ip": "198.51.100.8",
      "x-forwarded-for": "1.2.3.4, 203.0.113.99",
    });

    // TRUST_PROXY=false ignores ALL proxy headers even when TRUSTED_PROXY_HEADER is configured
    expect(
      extractClientIp(allProxyHeaders, {
        trustProxy: false,
        trustedProxyHeader: "cf-connecting-ip",
      })
    ).toBe("127.0.0.1");
    expect(
      extractClientIp(allProxyHeaders, {
        trustProxy: false,
        trustedProxyHeader: "cf-connecting-ip",
        remoteAddress: "::ffff:192.0.2.5",
      })
    ).toBe("192.0.2.5");

    // TRUSTED_PROXY_HEADER=none (or unknown) ignores ALL proxy headers even when TRUST_PROXY=true
    expect(
      extractClientIp(allProxyHeaders, {
        trustProxy: true,
        trustedProxyHeader: "none",
        remoteAddress: "192.0.2.9",
      })
    ).toBe("192.0.2.9");
    expect(
      extractClientIp(allProxyHeaders, {
        trustProxy: true,
        trustedProxyHeader: "bogus-header",
        remoteAddress: "192.0.2.9",
      })
    ).toBe("192.0.2.9");

    // Only the single configured header is trusted (never falls through to another proxy header)
    expect(
      extractClientIp(allProxyHeaders, {
        trustProxy: true,
        trustedProxyHeader: "cf-connecting-ip",
      })
    ).toBe("198.51.100.7");
    expect(
      extractClientIp(
        new Headers({
          "x-real-ip": "198.51.100.8",
          "x-forwarded-for": "1.2.3.4, 203.0.113.99",
        }),
        {
          trustProxy: true,
          trustedProxyHeader: "cf-connecting-ip",
          remoteAddress: "192.0.2.10",
        }
      )
    ).toBe("192.0.2.10");

    expect(
      extractClientIp(allProxyHeaders, {
        trustProxy: true,
        trustedProxyHeader: "x-real-ip",
      })
    ).toBe("198.51.100.8");
    expect(
      extractClientIp(
        new Headers({
          "cf-connecting-ip": "198.51.100.7",
          "x-forwarded-for": "1.2.3.4, 203.0.113.99",
        }),
        {
          trustProxy: true,
          trustedProxyHeader: "x-real-ip",
          remoteAddress: "192.0.2.11",
        }
      )
    ).toBe("192.0.2.11");

    // XFF right-side indexing with TRUSTED_PROXY_HOPS
    const xffHeaders = new Headers({
      "x-forwarded-for": "10.0.0.1, 8.8.8.8, 203.0.113.99",
    });
    expect(
      extractClientIp(xffHeaders, {
        trustProxy: true,
        trustedProxyHeader: "x-forwarded-for",
        trustedProxyHops: 1,
      })
    ).toBe("203.0.113.99");
    expect(
      extractClientIp(xffHeaders, {
        trustProxy: true,
        trustedProxyHeader: "x-forwarded-for",
        trustedProxyHops: 2,
      })
    ).toBe("8.8.8.8");

    // Short XFF chain (< TRUSTED_PROXY_HOPS) MUST be rejected and NEVER fall back to parts[0]
    expect(
      extractClientIp(new Headers({ "x-forwarded-for": "198.51.100.77" }), {
        trustProxy: true,
        trustedProxyHeader: "x-forwarded-for",
        trustedProxyHops: 2,
        remoteAddress: "192.0.2.50",
      })
    ).toBe("192.0.2.50");
    expect(
      extractClientIp(
        new Headers({ "x-forwarded-for": "198.51.100.77, 198.51.100.88" }),
        {
          trustProxy: true,
          trustedProxyHeader: "x-forwarded-for",
          trustedProxyHops: 3,
          remoteAddress: "192.0.2.51",
        }
      )
    ).toBe("192.0.2.51");

    // Invalid element at parts[parts.length - hops] MUST NOT fall back to parts[0]
    expect(
      extractClientIp(
        new Headers({ "x-forwarded-for": "198.51.100.77, garbage-ip, 203.0.113.99" }),
        {
          trustProxy: true,
          trustedProxyHeader: "x-forwarded-for",
          trustedProxyHops: 2,
          remoteAddress: "192.0.2.52",
        }
      )
    ).toBe("192.0.2.52");
    expect(
      extractClientIp(new Headers({ "x-forwarded-for": "garbage-ip" }), {
        trustProxy: true,
        trustedProxyHeader: "x-forwarded-for",
      })
    ).toBe("127.0.0.1");
  });
});

describe("Outbound allowlist (v1.2: twitterapi.io removed)", () => {
  it("only FxTwitter and the Gemini endpoints are reachable, over https", () => {
    expect([...ALLOWED_UPSTREAM_HOSTS].sort()).toEqual([
      "aiplatform.googleapis.com",
      "api.fxtwitter.com",
      "generativelanguage.googleapis.com",
    ]);
    expect(isAllowedUpstreamUrl("https://api.fxtwitter.com/i/status/2126661354790785099")).toBe(true);
    for (const url of [
      "https://api.twitterapi.io/twitter/tweet/replies?tweetId=1",
      "http://api.fxtwitter.com/i/status/1",
      "https://api.fxtwitter.com:8443/i/status/1",
      "https://user:pass@api.fxtwitter.com/i/status/1",
      "https://api.fxtwitter.com.evil.example/i/status/1",
      "https://169.254.169.254/latest/meta-data",
      "not a url",
    ]) {
      expect(isAllowedUpstreamUrl(url), url).toBe(false);
    }
  });

  it("proxyFetch refuses a non-allowlisted host before any network I/O", async () => {
    const fetchImpl = vi.fn();
    await expect(
      proxyFetch("https://api.twitterapi.io/twitter/tweet/replies?tweetId=1", {
        fetchImpl: fetchImpl as never,
      })
    ).rejects.toBeInstanceOf(UpstreamHostNotAllowedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("CORS origin allowlist", () => {
  it("allows localhost and valid Chrome extension origins in dev mode, blocks untrusted web origins", () => {
    expect(
      isAllowedOrigin("http://localhost:3000", { nodeEnv: "development" })
    ).toBe(true);
    expect(
      isAllowedOrigin("http://127.0.0.1:3000", { nodeEnv: "development" })
    ).toBe(true);
    expect(
      isAllowedOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnop", {
        nodeEnv: "development",
        allowedExtensionIds: "",
      })
    ).toBe(true);
    expect(
      isAllowedOrigin("https://evil.example.com", { nodeEnv: "development" })
    ).toBe(false);
    expect(
      isAllowedOrigin("chrome-extension://invalid", { nodeEnv: "development" })
    ).toBe(false);
    expect(isAllowedOrigin(null, { nodeEnv: "development" })).toBe(false);
  });

  it("tightens production CORS by blocking localhost and wildcard chrome-extension origins", () => {
    const extA = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const extB = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";

    // Production without ALLOWED_EXTENSION_IDS blocks all chrome-extension://* and localhost
    expect(
      isAllowedOrigin(extA, {
        nodeEnv: "production",
        allowedExtensionIds: "",
      })
    ).toBe(false);
    expect(
      isAllowedOrigin("http://localhost:3000", {
        nodeEnv: "production",
        allowedWebOrigins: "http://localhost:3000",
      })
    ).toBe(false);
    expect(
      isAllowedOrigin("http://127.0.0.1:3000", {
        nodeEnv: "production",
      })
    ).toBe(false);

    // Production WITH ALLOWED_EXTENSION_IDS allows only the listed extension ID
    expect(
      isAllowedOrigin(extA, {
        nodeEnv: "production",
        allowedExtensionIds: "abcdefghijklmnopabcdefghijklmnop",
      })
    ).toBe(true);
    expect(
      isAllowedOrigin(extB, {
        nodeEnv: "production",
        allowedExtensionIds: "abcdefghijklmnopabcdefghijklmnop",
      })
    ).toBe(false);

    // Production allows configured HTTPS APP_ORIGIN / ALLOWED_ORIGINS
    expect(
      isAllowedOrigin("https://worthread.example.com", {
        nodeEnv: "production",
        appOrigin: "https://worthread.example.com",
      })
    ).toBe(true);

    // Production allows legitimate non-loopback same-origin
    expect(
      isAllowedOrigin("https://worthread.example.com", {
        nodeEnv: "production",
        requestUrl: "https://worthread.example.com/api/rate",
      })
    ).toBe(true);
  });

  it("blocks ALL loopback origins (http & https) in production even if explicitly allowlisted or same-origin", () => {
    const loopbackOrigins = [
      "http://localhost:3000",
      "https://localhost:3000",
      "http://sub.localhost:3000",
      "https://api.localhost:8443",
      "http://127.0.0.1:3000",
      "https://127.0.0.1:3000",
      "https://127.42.0.1:3000",
      "http://0.0.0.0:3000",
      "https://0.0.0.0:3000",
      "http://[::1]:3000",
      "https://[::1]:3000",
      "https://[0:0:0:0:0:0:0:1]:3000",
      "http://[::ffff:127.0.0.1]:3000",
      "https://[::ffff:127.0.0.1]:3000",
      "http://[::]:3000",
      "https://[::]:3000",
    ];

    for (const origin of loopbackOrigins) {
      expect(isLoopbackOrigin(origin)).toBe(true);

      // Rejected even when misconfigured into ALLOWED_ORIGINS / APP_ORIGIN / ALLOWED_WEB_ORIGINS
      expect(
        isAllowedOrigin(origin, {
          nodeEnv: "production",
          appOrigin: origin,
          allowedOrigins: origin,
          allowedWebOrigins: origin,
        })
      ).toBe(false);

      // Rejected even when matching exact same-origin requestUrl
      expect(
        isAllowedOrigin(origin, {
          nodeEnv: "production",
          requestUrl: `${origin}/api/rate`,
        })
      ).toBe(false);
    }

    // Non-loopback production origins are NOT classified as loopback
    expect(isLoopbackOrigin("https://worthread.example.com")).toBe(false);
    expect(isLoopbackOrigin("https://localhost.example.com")).toBe(false);
  });
});
