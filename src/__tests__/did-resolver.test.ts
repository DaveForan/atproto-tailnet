import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DIDResolver, didWebToUrl, isPublicAddress, isPublicHost } from "../identity/resolver.js";

describe("didWebToUrl", () => {
  it("converts root domain to .well-known path", () => {
    expect(didWebToUrl("did:web:example.com")).toBe(
      "https://example.com/.well-known/did.json",
    );
  });

  it("converts domain with path segments", () => {
    expect(didWebToUrl("did:web:example.com:users:alice")).toBe(
      "https://example.com/users/alice/did.json",
    );
  });

  it("decodes percent-encoded port in host", () => {
    expect(didWebToUrl("did:web:localhost%3A3000")).toBe(
      "https://localhost:3000/.well-known/did.json",
    );
  });

  it("handles single sub-path", () => {
    expect(didWebToUrl("did:web:w3c.github.io:did-resolution")).toBe(
      "https://w3c.github.io/did-resolution/did.json",
    );
  });
});

describe("DIDResolver", () => {
  let resolver: DIDResolver;

  beforeEach(() => {
    resolver = new DIDResolver({ cacheTtlMs: 500, hostCheck: async () => true });
  });

  afterEach(() => {
    resolver.clearCache();
    vi.restoreAllMocks();
  });

  it("returns null for unsupported DID methods", async () => {
    const key = await resolver.resolve("did:key:z6MkpTHR8VNs64");
    expect(key).toBeNull();
  });

  it("resolves did:web by fetching .well-known/did.json", async () => {
    const mockDoc = {
      id: "did:web:example.com",
      verificationMethod: [
        {
          id: "did:web:example.com#key-1",
          type: "JsonWebKey2020",
          controller: "did:web:example.com",
          publicKeyJwk: {
            kty: "OKP",
            crv: "Ed25519",
            x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik",
          },
        },
      ],
      assertionMethod: ["did:web:example.com#key-1"],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockDoc,
      }),
    );

    const key = await resolver.resolve("did:web:example.com");
    expect(key).not.toBeNull();
    expect(fetch).toHaveBeenCalledWith(
      "https://example.com/.well-known/did.json",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: expect.any(String) }),
      }),
    );
  });

  it("resolves did:plc via plc.directory", async () => {
    const mockDoc = {
      id: "did:plc:abc123",
      verificationMethod: [
        {
          id: "did:plc:abc123#atproto",
          type: "JsonWebKey2020",
          publicKeyJwk: {
            kty: "OKP",
            crv: "Ed25519",
            x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik",
          },
        },
      ],
      authentication: ["did:plc:abc123#atproto"],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockDoc,
      }),
    );

    const key = await resolver.resolve("did:plc:abc123");
    expect(key).not.toBeNull();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("plc.directory/did%3Aplc%3Aabc123"),
      expect.any(Object),
    );
  });

  it("returns null when fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 404 }),
    );

    const key = await resolver.resolve("did:web:nonexistent.example.com");
    expect(key).toBeNull();
  });

  it("returns null when fetch throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("network error")),
    );

    const key = await resolver.resolve("did:web:unreachable.example.com");
    expect(key).toBeNull();
  });

  it("returns null for DID document with no usable keys", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "did:web:empty.example.com",
          verificationMethod: [],
        }),
      }),
    );

    const key = await resolver.resolve("did:web:empty.example.com");
    expect(key).toBeNull();
  });

  it("caches resolved keys", async () => {
    const mockDoc = {
      id: "did:web:cached.example.com",
      verificationMethod: [
        {
          id: "did:web:cached.example.com#key-1",
          type: "JsonWebKey2020",
          publicKeyJwk: {
            kty: "OKP",
            crv: "Ed25519",
            x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik",
          },
        },
      ],
      assertionMethod: ["did:web:cached.example.com#key-1"],
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockDoc,
    });
    vi.stubGlobal("fetch", fetchMock);

    const key1 = await resolver.resolve("did:web:cached.example.com");
    const key2 = await resolver.resolve("did:web:cached.example.com");

    expect(key1).not.toBeNull();
    expect(key2).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("invalidate() forces re-fetch", async () => {
    const mockDoc = {
      id: "did:web:inv.example.com",
      verificationMethod: [
        {
          id: "did:web:inv.example.com#key-1",
          type: "JsonWebKey2020",
          publicKeyJwk: {
            kty: "OKP",
            crv: "Ed25519",
            x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik",
          },
        },
      ],
      assertionMethod: ["did:web:inv.example.com#key-1"],
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockDoc,
    });
    vi.stubGlobal("fetch", fetchMock);

    await resolver.resolve("did:web:inv.example.com");
    resolver.invalidate("did:web:inv.example.com");
    await resolver.resolve("did:web:inv.example.com");

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const ED_JWK = { kty: "OKP", crv: "Ed25519", x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik" };
  const stubDoc = (doc: unknown) =>
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => doc }));

  it("does not use a key that neither assertionMethod nor authentication names", async () => {
    const id = "did:web:fallback.example.com";
    stubDoc({
      id,
      verificationMethod: [{ id: `${id}#key-1`, type: "JsonWebKey2020", publicKeyJwk: ED_JWK }],
      keyAgreement: [`${id}#key-1`],
    });
    expect(await resolver.resolve(id)).toBeNull();
  });

  it("uses a key that authentication names when assertionMethod names none, also by relative id", async () => {
    const id = "did:web:auth.example.com";
    stubDoc({
      id,
      verificationMethod: [{ id: `${id}#key-1`, type: "JsonWebKey2020", publicKeyJwk: ED_JWK }],
      assertionMethod: [],
      authentication: ["#key-1"],
    });
    expect(await resolver.resolve(id)).not.toBeNull();
  });

  it("refuses a did:plc document whose id is another DID", async () => {
    stubDoc({
      id: "did:plc:other",
      verificationMethod: [{ id: "did:plc:other#k", type: "JsonWebKey2020", publicKeyJwk: ED_JWK }],
      authentication: ["did:plc:other#k"],
    });
    expect(await resolver.resolve("did:plc:wanted")).toBeNull();
    expect(await resolver.resolveTyped("did:plc:wanted")).toBeNull();
  });

  it("guarded requests use their own agent with no kept-alive sockets", async () => {
    const { guardedAgent } = await import("../identity/resolver.js");
    const https = await import("node:https");
    expect(guardedAgent).not.toBe(https.globalAgent);
    expect((guardedAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
  });
});

describe("DIDResolver trust boundaries", () => {
  const jwk = { kty: "OKP", crv: "Ed25519", x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik" };
  const docFor = (id: string) => ({
    id,
    verificationMethod: [{ id: `${id}#k`, type: "JsonWebKey2020", publicKeyJwk: jwk }],
    assertionMethod: [`${id}#k`],
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not fetch when the host check refuses the host", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const resolver = new DIDResolver({ hostCheck: async () => false });

    expect(await resolver.resolve("did:web:internal.example.com")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a document whose id is not the requested DID", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => docFor("did:web:evil.example.com") }),
    );
    const resolver = new DIDResolver({ hostCheck: async () => true });

    expect(await resolver.resolve("did:web:victim.example.com")).toBeNull();
  });

  it("answers locally hosted DIDs without any network access", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const resolver = new DIDResolver({
      localLookup: async (did) => (did === "did:web:localhost%3A3000:collective:a" ? jwk : null),
      hostCheck: async () => false,
    });

    expect(await resolver.resolve("did:web:localhost%3A3000:collective:a")).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores non-Ed25519 keys", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "did:web:p256.example.com",
          verificationMethod: [
            {
              id: "did:web:p256.example.com#k",
              type: "JsonWebKey2020",
              publicKeyJwk: { kty: "EC", crv: "P-256", x: "AA", y: "AA" },
            },
          ],
        }),
      }),
    );
    const resolver = new DIDResolver({ hostCheck: async () => true });

    expect(await resolver.resolve("did:web:p256.example.com")).toBeNull();
  });

  it("classifies loopback, private, link-local and mapped addresses as non-public", () => {
    for (const addr of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1",
      // IPv4-compatible, unparsed mapped form, 6to4, Teredo, local NAT64, site-local
      "::7f00:1", "0:0:0:0:0:ffff:808:808", "2002:7f00:1::1", "2001:0:4136:e378::1", "64:ff9b:1::a00:1", "fec0::1",
    ]) {
      expect(isPublicAddress(addr), addr).toBe(false);
    }
    for (const addr of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2001:db9::1"]) {
      expect(isPublicAddress(addr), addr).toBe(true);
    }
  });

  it("refuses IP-literal, loopback and non-default-port hosts by default", async () => {
    expect(await isPublicHost("127.0.0.1")).toBe(false);
    expect(await isPublicHost("[::1]")).toBe(false);
    expect(await isPublicHost("169.254.169.254")).toBe(false);
    expect(await isPublicHost("localhost")).toBe(false);
    expect(await isPublicHost("example.com:2019")).toBe(false);
    expect(await isPublicHost("8.8.8.8")).toBe(true);
  });
});

describe("guardedGetJson (did:web fetch from untrusted hosts)", () => {
  it("refuses plain http", async () => {
    const { guardedGetJson } = await import("../identity/resolver.js");
    await expect(guardedGetJson("http://example.com/did.json", { timeoutMs: 1000, maxBytes: 1024 })).rejects.toThrow(
      /https/,
    );
  });

  it.each(["https://127.0.0.1/did.json", "https://[::1]/did.json", "https://10.0.0.1/did.json", "https://[::ffff:7f00:1]/did.json"])(
    "refuses non-public IP literal %s without connecting",
    async (url) => {
      const { guardedGetJson } = await import("../identity/resolver.js");
      await expect(guardedGetJson(url, { timeoutMs: 1000, maxBytes: 1024 })).rejects.toThrow(/non-public/);
    },
  );
});

describe("guardedRequest (outbound requests to peer-chosen hosts)", () => {
  it("refuses plain http and non-public IP literals for POST too, without connecting", async () => {
    const { guardedRequest } = await import("../identity/resolver.js");
    const opts = { method: "POST" as const, body: "{}", timeoutMs: 1000, maxBytes: 1024 };
    await expect(guardedRequest("http://example.com/x", opts)).rejects.toThrow(/https/);
    for (const url of ["https://127.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/x", "https://100.64.0.1/x"]) {
      await expect(guardedRequest(url, opts)).rejects.toThrow(/non-public/);
    }
  });

  it("the connect-time lookup refuses a name that answers with a private address", async () => {
    const dns = await import("node:dns");
    const spy = vi.spyOn(dns.default, "lookup").mockImplementation(((_h: string, _o: unknown, cb: (e: null, a: unknown) => void) =>
      cb(null, [{ address: "10.1.2.3", family: 4 }])) as never);
    try {
      const { guardedLookup } = await import("../identity/resolver.js");
      const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => guardedLookup("rebind.example", {}, (e) => resolve(e)));
      expect(err?.code).toBe("EPRIVATE");
    } finally {
      spy.mockRestore();
    }
  });

  it("error texts for callers are short and carry no remote content", async () => {
    const { outboundErrorText } = await import("../identity/resolver.js");
    expect(outboundErrorText(Object.assign(new Error("x"), { code: "EPRIVATE" }))).toBe("address not allowed");
    expect(outboundErrorText(new Error("<html>secret internal page</html>"))).toBe("unreachable");
  });
});
