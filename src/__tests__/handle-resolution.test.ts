/** A DNS answer for a handle counts only when a TLS path agrees (forged DNS, unsigned zones). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const dnsMock = vi.hoisted(() => {
  const resolverTxt = vi.fn();
  const setServers = vi.fn();
  return {
    resolveTxt: vi.fn(),
    lookup: vi.fn(),
    resolverTxt,
    setServers,
    Resolver: vi.fn(function (this: Record<string, unknown>) {
      this.setServers = setServers;
      this.resolveTxt = resolverTxt;
    }),
  };
});
vi.mock("node:dns/promises", () => ({ ...dnsMock, default: dnsMock }));
vi.mock("../db/index.js", () => ({ db: {}, pool: {} }));

const net = vi.hoisted(() => ({
  resolvesToPublicAddresses: vi.fn(async () => true),
  guardedRequest: vi.fn(),
}));
vi.mock("../identity/resolver.js", async (orig) => ({
  ...(await orig<typeof import("../identity/resolver.js")>()),
  ...net,
}));

const cfg = vi.hoisted(() => ({ handleDnsServers: [] as string[] }));
vi.mock("../config.js", async (orig) => {
  const real = await orig<typeof import("../config.js")>();
  return { ...real, config: new Proxy(real.config, { get: (t, k) => (k === "handleDnsServers" ? cfg.handleDnsServers : t[k as keyof typeof t]) }) };
});

const REAL = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const FORGED = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";

function bluesky(did: string | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => (did ? { ok: true, json: async () => ({ did }) } : { ok: false, status: 400, json: async () => ({}) })),
  );
}
function wellKnown(did: string | null) {
  net.guardedRequest.mockResolvedValue(did ? { ok: true, text: did } : { ok: false, text: "" });
}

beforeEach(() => {
  cfg.handleDnsServers = [];
  dnsMock.resolveTxt.mockRejectedValue(new Error("ENOTFOUND"));
  wellKnown(null);
  bluesky(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("resolveHandleToDid", async () => {
  const { resolveHandleToDid } = await import("../identity/handles.js");

  it("accepts a DNS answer that the Bluesky resolver confirms", async () => {
    dnsMock.resolveTxt.mockResolvedValue([[`did=${REAL}`]]);
    bluesky(REAL);
    expect(await resolveHandleToDid("alice.example.com")).toBe(REAL);
    expect(net.guardedRequest).not.toHaveBeenCalled();
  });

  it("accepts a DNS answer that .well-known confirms when Bluesky does not know the handle", async () => {
    dnsMock.resolveTxt.mockResolvedValue([[`did=${REAL}`]]);
    wellKnown(REAL);
    expect(await resolveHandleToDid("alice.example.com")).toBe(REAL);
  });

  it("refuses a DNS answer that no TLS path confirms", async () => {
    dnsMock.resolveTxt.mockResolvedValue([[`did=${FORGED}`]]);
    bluesky(REAL);
    wellKnown(REAL);
    expect(await resolveHandleToDid("alice.example.com")).toBeNull();

    bluesky(null);
    wellKnown(null);
    expect(await resolveHandleToDid("alice.example.com")).toBeNull();
  });

  it("joins the chunks of one TXT record", async () => {
    dnsMock.resolveTxt.mockResolvedValue([["did=did:plc:aaaaaaaaaaaa", "aaaaaaaaaaaa"]]);
    bluesky(REAL);
    expect(await resolveHandleToDid("alice.example.com")).toBe(REAL);
  });

  it("uses .well-known, then Bluesky, when DNS has no record", async () => {
    wellKnown(REAL);
    expect(await resolveHandleToDid("alice.bsky.social")).toBe(REAL);

    wellKnown(null);
    bluesky(REAL);
    expect(await resolveHandleToDid("alice.bsky.social")).toBe(REAL);
  });

  it("refuses input that is not a handle before any lookup", async () => {
    expect(await resolveHandleToDid("not a handle")).toBeNull();
    expect(dnsMock.resolveTxt).not.toHaveBeenCalled();
  });
});

describe("HANDLE_DNS_SERVERS", () => {
  it("sends TXT lookups to the configured validating resolver", async () => {
    vi.resetModules();
    cfg.handleDnsServers = ["10.250.252.2:5353"];
    dnsMock.resolverTxt.mockResolvedValue([[`did=${REAL}`]]);
    bluesky(REAL);
    const { resolveHandleToDid } = await import("../identity/handles.js");

    expect(await resolveHandleToDid("alice.example.com")).toBe(REAL);
    expect(dnsMock.setServers).toHaveBeenCalledWith(["10.250.252.2:5353"]);
    expect(dnsMock.resolverTxt).toHaveBeenCalledWith("_atproto.alice.example.com");
    expect(dnsMock.resolveTxt).not.toHaveBeenCalled();
  });
});
