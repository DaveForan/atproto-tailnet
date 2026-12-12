import { describe, it, expect, vi } from "vitest";

vi.hoisted(() => {
  process.env.OPERATOR_DIDS = "did:plc:operator, did:web:Ops.Example.COM:team:Alice";
});
vi.mock("../db/index.js", () => ({ db: {}, pool: {} }));

import { isOperatorDid } from "../operator/policy.js";

describe("isOperatorDid", () => {
  it("compares did:web hosts without case, on the configured and the given side", () => {
    expect(isOperatorDid("did:web:ops.example.com:team:Alice")).toBe(true);
    expect(isOperatorDid("did:web:OPS.example.com:team:Alice")).toBe(true);
    expect(isOperatorDid("did:plc:operator")).toBe(true);
  });

  it("keeps the path case and refuses other DIDs", () => {
    expect(isOperatorDid("did:web:ops.example.com:team:alice")).toBe(false);
    expect(isOperatorDid("did:plc:someone")).toBe(false);
    expect(isOperatorDid(null)).toBe(false);
    expect(isOperatorDid("")).toBe(false);
  });
});
