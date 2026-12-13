/** Whether named HTTPS services are available: asked from the coordinator's health, kept for a minute. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("../config.js", () => ({
  config: { coordinatorUrl: "http://coord", coordinatorApiKey: "k", publicUrl: "https://tailnet.example.org", controlDomain: "control.example.org", baseDomain: "ts.example.org" },
}));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../orchestrator/coordinator-api.js", () => ({ CoordinatorApiClient: class { probeHealth = h.probe; } }));

import { reservedDeviceLabel } from "../acme/protected-hosts.js";
import { validateHostname } from "../orchestrator/hostnames.js";
import { deviceServiceDomain, httpsServiceDomain, httpsServicesAvailable, privateServiceDomain, resetHttpsServicesCache } from "../orchestrator/gateway.js";

beforeEach(() => {
  vi.clearAllMocks();
  resetHttpsServicesCache();
});

describe("httpsServicesAvailable", () => {
  it("is what the coordinator says, and is asked once a minute", async () => {
    h.probe.mockResolvedValue({ bootId: "b", gateway: true, serviceDomain: "svc.ts.example.com" });
    expect(await httpsServicesAvailable(1_000)).toBe(true);
    expect(await httpsServicesAvailable(30_000)).toBe(true);
    expect(h.probe).toHaveBeenCalledTimes(1);
    h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null });
    expect(await httpsServicesAvailable(62_000)).toBe(false);
    expect(h.probe).toHaveBeenCalledTimes(2);
  });

  it("an unreachable coordinator keeps the last answer and is asked again next time", async () => {
    h.probe.mockResolvedValueOnce(null);
    expect(await httpsServicesAvailable(1_000)).toBe(false);
    h.probe.mockResolvedValueOnce({ bootId: "b", gateway: true, serviceDomain: "svc.ts.example.com" });
    expect(await httpsServicesAvailable(2_000)).toBe(true);
    h.probe.mockResolvedValueOnce(null);
    expect(await httpsServicesAvailable(200_000)).toBe(true);
  });

  it("names services under the coordinator's service domain only", async () => {
    h.probe.mockResolvedValue({ bootId: "b", gateway: true, serviceDomain: "svc.ts.example.com" });
    expect(await httpsServiceDomain(1_000)).toBe("svc.ts.example.com");
    resetHttpsServicesCache();
    // A gateway without a service domain would need the control-plane certificate (ADR-0038)
    h.probe.mockResolvedValue({ bootId: "b", gateway: true, serviceDomain: null });
    expect(await httpsServicesAvailable(1_000)).toBe(false);
    expect(await httpsServiceDomain(1_000)).toBeNull();
  });

  it("offers device mode only with the coordinator's private service domain; it needs no gateway", async () => {
    h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null, privateServiceDomain: "svc.internal" });
    expect(await privateServiceDomain(1_000)).toBe("svc.internal");
    expect(await httpsServicesAvailable(1_000)).toBe(false);
    resetHttpsServicesCache();
    // A coordinator without the change does not report the domain
    h.probe.mockResolvedValue({ bootId: "b", gateway: true, serviceDomain: "svc.ts.example.com" });
    expect(await privateServiceDomain(1_000)).toBeNull();
    resetHttpsServicesCache();
    h.probe.mockResolvedValue(null);
    expect(await privateServiceDomain(1_000)).toBeNull();
  });

  it("offers public certificates on devices only with the coordinator's device service domain", async () => {
    h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null, privateServiceDomain: "svc.internal", deviceServiceDomain: "dev.example.com" });
    expect(await deviceServiceDomain(1_000)).toBe("dev.example.com");
    expect(await privateServiceDomain(1_000)).toBe("svc.internal");
    resetHttpsServicesCache();
    // A coordinator without the change does not report the domain
    h.probe.mockResolvedValue({ bootId: "b", gateway: true, serviceDomain: "svc.ts.example.com", privateServiceDomain: "svc.internal" });
    expect(await deviceServiceDomain(1_000)).toBeNull();
    resetHttpsServicesCache();
    h.probe.mockResolvedValue(null);
    expect(await deviceServiceDomain(1_000)).toBeNull();
  });

  it.each([
    ["the dashboard host", "tailnet.example.org"],
    ["a parent of the dashboard host", "example.org"],
    ["the control domain", "control.example.org"],
    ["the coordinator host", "coord"],
    ["BASE_DOMAIN", "ts.example.org"],
    ["a parent of BASE_DOMAIN", "ORG"],
  ])("a device service domain that is %s is not used", async (_name, domain) => {
    h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null, privateServiceDomain: "svc.internal", deviceServiceDomain: domain });
    expect(await deviceServiceDomain(1_000)).toBeNull();
    expect(await privateServiceDomain(1_000)).toBe("svc.internal");
  });

  it.each(["dev.tailnet.example.org", "dev.control.example.org"])("a device service domain under a host of the instance (%s) is used: the dashboard host can be the registered domain", async (domain) => {
    h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null, privateServiceDomain: "svc.internal", deviceServiceDomain: domain });
    expect(await deviceServiceDomain(1_000)).toBe(domain);
  });

  it("a device service domain under BASE_DOMAIN is used, and its label becomes a reserved tailnet address", async () => {
    expect(validateHostname("dev")).toEqual({ ok: false, error: "reserved" });
    expect(validateHostname("lab")).toEqual({ ok: true, name: "lab" });
    h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null, deviceServiceDomain: "Lab.ts.example.org" });
    expect(await deviceServiceDomain(1_000)).toBe("Lab.ts.example.org");
    expect(reservedDeviceLabel()).toBe("lab");
    expect(validateHostname("lab")).toEqual({ ok: false, error: "reserved" });
    expect(validateHostname("lab2")).toEqual({ ok: true, name: "lab2" });
    // Two labels under BASE_DOMAIN, or another domain, reserve nothing
    for (const domain of ["a.b.ts.example.org", "dev.example.com"]) {
      resetHttpsServicesCache();
      h.probe.mockResolvedValue({ bootId: "b", gateway: false, serviceDomain: null, deviceServiceDomain: domain });
      expect(await deviceServiceDomain(1_000)).toBe(domain);
      expect(reservedDeviceLabel()).toBeNull();
    }
    expect(validateHostname("lab")).toEqual({ ok: true, name: "lab" });
  });
});
