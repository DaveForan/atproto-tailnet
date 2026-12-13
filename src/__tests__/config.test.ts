import { describe, it, expect } from "vitest";
import { acmeDirectoryProblem, config, publicUrlProblem } from "../config.js";

describe("PUBLIC_URL in production", () => {
  it("a production process without PUBLIC_URL does not start in loopback mode", () => {
    expect(publicUrlProblem({ NODE_ENV: "production" })).toMatch(/PUBLIC_URL is required/);
    expect(publicUrlProblem({ NODE_ENV: "production", PUBLIC_URL: "" })).toMatch(/PUBLIC_URL is required/);
    expect(publicUrlProblem({ NODE_ENV: "production", DEV_LOOPBACK: "true" })).toMatch(/PUBLIC_URL is required/);
  });

  it("an explicit PUBLIC_URL, DEV_LOOPBACK=1 or a non-production process is accepted", () => {
    expect(publicUrlProblem({ NODE_ENV: "production", PUBLIC_URL: "https://tailnets.example.com" })).toBeNull();
    expect(publicUrlProblem({ NODE_ENV: "production", PUBLIC_URL: "http://127.0.0.1:3000" })).toBeNull();
    expect(publicUrlProblem({ NODE_ENV: "production", DEV_LOOPBACK: "1" })).toBeNull();
    expect(publicUrlProblem({ NODE_ENV: "development" })).toBeNull();
    expect(publicUrlProblem({})).toBeNull();
  });
});

describe("ACME settings", () => {
  it("default to the Let's Encrypt production directory, with insecure mode off", () => {
    expect(config.acmeDirectoryUrl).toBe("https://acme-v02.api.letsencrypt.org/directory");
    expect(config.acmeAllowInsecure).toBe(false);
    expect(config.acmeContactEmail).toBeUndefined();
  });

  it("a directory over http needs the test switch", () => {
    expect(acmeDirectoryProblem({ acmeDirectoryUrl: "http://127.0.0.1:14000/dir", acmeAllowInsecure: false })).toMatch(/https/);
    expect(acmeDirectoryProblem({ acmeDirectoryUrl: "http://127.0.0.1:14000/dir", acmeAllowInsecure: true })).toBeNull();
    expect(acmeDirectoryProblem({ acmeDirectoryUrl: "https://acme-staging-v02.api.letsencrypt.org/directory", acmeAllowInsecure: false })).toBeNull();
  });
});
