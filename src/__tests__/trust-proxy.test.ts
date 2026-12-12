import { describe, it, expect } from "vitest";
import express from "express";
import session from "express-session";
import type { AddressInfo } from "node:net";

async function setCookieBehindProxy(trustProxy: number): Promise<string | null> {
  const app = express();
  app.set("trust proxy", trustProxy);
  app.use(session({ secret: "x".repeat(32), resave: false, saveUninitialized: false, cookie: { secure: true } }));
  app.get("/login", (req, res) => {
    req.session.userId = "u";
    res.end("ok");
  });
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/login`, { headers: { "X-Forwarded-Proto": "https" } });
    return res.headers.get("set-cookie");
  } finally {
    server.close();
  }
}

describe("trust proxy and secure session cookies", () => {
  it("issues the secure cookie behind one trusted proxy", async () => {
    expect(await setCookieBehindProxy(1)).toMatch(/connect\.sid=.*Secure/);
  });

  it("never issues it when the proxy is not trusted (sign-in would loop)", async () => {
    expect(await setCookieBehindProxy(0)).toBeNull();
  });
});

describe("TRUST_PROXY as proxy addresses", () => {
  it("takes the client address from a listed proxy only", async () => {
    const seen = async (trust: string) => {
      const app = express();
      app.set("trust proxy", trust);
      app.get("/", (req, res) => { res.json({ ip: req.ip, secure: req.secure }); });
      const server = app.listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" } });
      server.close();
      return (await res.json()) as { ip: string; secure: boolean };
    };
    expect(await seen("127.0.0.1,10.250.250.2")).toEqual({ ip: "203.0.113.9", secure: true });
    expect(await seen("10.250.251.250,10.250.250.2")).toEqual({ ip: "127.0.0.1", secure: false });
  });
});
