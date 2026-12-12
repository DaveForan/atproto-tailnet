import { describe, it, expect } from "vitest";
import * as crypto from "node:crypto";
import type { PublicKeyResolver } from "../credentials/verifier.js";
import { verifyHolderBinding } from "../credentials/verifier.js";
import { generateHolderChallenge } from "../credentials/issuer.js";
import { signDetached } from "../identity/keys.js";
import {
  buildAnnouncements,
  descriptorPayload,
  filterImportedPrefixes,
  isFresh,
  makeHandshakeCallbacks,
  signMessage,
  signedPayload,
  verifyMessage,
  MAX_MESSAGE_SKEW_MS,
} from "../federation/auth.js";
import {
  createHandshake,
  initiateHello,
  handleHello,
  handleChallenge,
  handleCommit,
  handleEstablished,
  challengeResponsePayload,
} from "../federation/handshake.js";
import type { RouteAnnouncement } from "../federation/protocol.js";

const ALPHA = "did:web:alpha.example.com";
const BETA = "did:web:beta.example.com";
const MALLORY = "did:web:mallory.example.com";

function party(did: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    did,
    publicKey,
    sign: async (payload: string) => signDetached(privateKey, payload),
  };
}

const alpha = party(ALPHA);
const beta = party(BETA);
const mallory = party(MALLORY);

const resolver: PublicKeyResolver = {
  resolve: async (did) =>
    ({ [ALPHA]: alpha.publicKey, [BETA]: beta.publicKey, [MALLORY]: mallory.publicKey })[did] ?? null,
};

/** What an HTTP hop does to a message. */
const wire = <T>(message: T): T => JSON.parse(JSON.stringify(message));

async function callbacksFor(p: ReturnType<typeof party>, cidrs: string[], allow = true) {
  return makeHandshakeCallbacks({
    sign: p.sign,
    resolver,
    evaluatePolicy: async () => allow,
    routes: await buildAnnouncements(p.did, cidrs, p.sign),
  });
}

describe("CFP handshake with real signatures", () => {
  it("completes end to end and both sides can authenticate every reply", async () => {
    const aCb = await callbacksFor(alpha, ["10.1.0.0/24"]);
    const bCb = await callbacksFor(beta, ["10.2.0.0/24"]);

    const hello = await initiateHello(
      createHandshake(ALPHA), BETA, "peer", ["10.1.0.0/24"], ["route-exchange"], aCb,
    );
    const challenge = await handleHello(
      createHandshake(BETA), wire(hello.message), ["10.2.0.0/24"], ["route-exchange"], bCb,
    );
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) return;

    const challengeMsg = wire(challenge.message);
    expect(await verifyMessage(resolver, BETA, challengeMsg, ALPHA)).toBe(true);

    const commit = await handleChallenge(hello.state, challengeMsg, aCb);
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;

    const established = await handleCommit(challenge.state, wire(commit.message), bCb);
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const establishedMsg = wire(established.message);
    expect(await verifyMessage(resolver, BETA, establishedMsg, ALPHA)).toBe(true);

    const final = handleEstablished(commit.state, establishedMsg);
    expect(final.phase).toBe("established");
    expect(final.sessionId).toBe(established.state.sessionId);

    expect(filterImportedPrefixes(establishedMsg.initialRoutes, ["10.2.0.0/24"], BETA)).toEqual(["10.2.0.0/24"]);
    expect(filterImportedPrefixes(commit.message.initialRoutes, ["10.1.0.0/24"], ALPHA)).toEqual(["10.1.0.0/24"]);
  });

  it("rejects a HELLO signed by a different key than its claimed DID", async () => {
    const forged = await initiateHello(
      createHandshake(ALPHA), BETA, "peer", [], ["route-exchange"], await callbacksFor(mallory, []),
    );
    const result = await handleHello(
      createHandshake(BETA), wire(forged.message), [], ["route-exchange"], await callbacksFor(beta, []),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("signature");
  });

  it("rejects a HELLO that was signed for another collective", async () => {
    const hello = await initiateHello(
      createHandshake(ALPHA), BETA, "peer", [], ["route-exchange"], await callbacksFor(alpha, []),
    );
    const result = await handleHello(
      createHandshake(MALLORY), wire(hello.message), [], ["route-exchange"], await callbacksFor(mallory, []),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("signature");
  });

  it("rejects a HELLO altered in transit", async () => {
    const hello = await initiateHello(
      createHandshake(ALPHA), BETA, "peer", ["10.1.0.0/24"], ["route-exchange"], await callbacksFor(alpha, []),
    );
    const altered = { ...wire(hello.message), offeredCidrs: ["0.0.0.0/0"] };
    const result = await handleHello(
      createHandshake(BETA), altered, [], ["route-exchange"], await callbacksFor(beta, []),
    );
    expect(result.ok).toBe(false);
  });

  it("denies a correctly signed HELLO when policy refuses the peer", async () => {
    const hello = await initiateHello(
      createHandshake(MALLORY), BETA, "peer", [], ["route-exchange"], await callbacksFor(mallory, []),
    );
    const result = await handleHello(
      createHandshake(BETA), wire(hello.message), [], ["route-exchange"], await callbacksFor(beta, [], false),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Policy");
  });

  it("rejects a COMMIT whose nonce was signed by someone else", async () => {
    const aCb = await callbacksFor(alpha, []);
    const bCb = await callbacksFor(beta, []);
    const hello = await initiateHello(createHandshake(ALPHA), BETA, "peer", [], ["route-exchange"], aCb);
    const challenge = await handleHello(createHandshake(BETA), wire(hello.message), [], ["route-exchange"], bCb);
    if (!challenge.ok) throw new Error("setup failed");

    // Mallory replays alpha's HELLO, gets the challenge, and answers as alpha.
    const stolen = await handleChallenge(hello.state, wire(challenge.message), await callbacksFor(mallory, []));
    if (!stolen.ok) throw new Error("setup failed");
    const result = await handleCommit(challenge.state, wire(stolen.message), bCb);
    expect(result.ok).toBe(false);
  });
});

describe("message signing", () => {
  it("signs session messages so the peer can verify them after transport", async () => {
    const keepalive = await signMessage(
      { type: "KEEPALIVE" as const, sessionId: "s1", sequenceNumber: 7, timestamp: new Date().toISOString() },
      BETA,
      alpha.sign,
    );
    expect(await verifyMessage(resolver, ALPHA, wire(keepalive), BETA)).toBe(true);
    expect(await verifyMessage(resolver, BETA, wire(keepalive), BETA)).toBe(false);
    expect(await verifyMessage(resolver, ALPHA, { ...wire(keepalive), sessionId: "s2" }, BETA)).toBe(false);
    expect(await verifyMessage(resolver, "did:web:unknown.example.com", wire(keepalive), BETA)).toBe(false);
  });

  it("refuses unsigned messages", async () => {
    expect(await verifyMessage(resolver, ALPHA, { signature: "" }, BETA)).toBe(false);
    expect(await verifyMessage(resolver, ALPHA, {}, BETA)).toBe(false);
  });

  it("excludes the signature from the signed payload and adds the audience", () => {
    expect(signedPayload({ a: 1, signature: "x", b: 2 }, BETA)).toBe(`{"a":1,"aud":"${BETA}","b":2}`);
    expect(descriptorPayload({ a: 1, signature: "x", b: 2 })).toBe('{"a":1,"b":2}');
  });

  it("a message signed for one collective does not verify for another", async () => {
    const revoke = await signMessage(
      { type: "LINK_REVOKE" as const, messageId: "m1", collectiveDid: ALPHA, permanent: true, timestamp: new Date().toISOString() },
      BETA,
      alpha.sign,
    );
    expect(await verifyMessage(resolver, ALPHA, wire(revoke), BETA)).toBe(true);
    expect(await verifyMessage(resolver, ALPHA, wire(revoke), MALLORY)).toBe(false);
  });

  it("a message signed without an audience does not verify", async () => {
    const unsigned = { type: "KEEPALIVE" as const, sessionId: "s1", sequenceNumber: 1, timestamp: new Date().toISOString() };
    const old = { ...unsigned, signature: await alpha.sign(descriptorPayload(unsigned)) };
    expect(await verifyMessage(resolver, ALPHA, old, BETA)).toBe(false);
  });

  it("refuses a message that transmits an aud member, and an empty audience", async () => {
    const unsigned = { type: "KEEPALIVE" as const, sessionId: "s1", sequenceNumber: 1, timestamp: new Date().toISOString(), aud: BETA };
    const forged = { ...unsigned, signature: await alpha.sign(descriptorPayload(unsigned)) };
    expect(await verifyMessage(resolver, ALPHA, forged, BETA)).toBe(false);
    expect(() => signedPayload(unsigned, BETA)).toThrow();
    expect(() => signedPayload({ a: 1 }, "")).toThrow();
  });

  it("signs the JCS form, so transmitted key order does not matter", async () => {
    const keepalive = await signMessage(
      { type: "KEEPALIVE" as const, sessionId: "s1", sequenceNumber: 1, timestamp: new Date().toISOString() },
      BETA,
      alpha.sign,
    );
    const reordered = Object.fromEntries(Object.entries(wire(keepalive)).reverse());
    expect(signedPayload(reordered, BETA)).toBe(signedPayload(keepalive, BETA));
    expect(await verifyMessage(resolver, ALPHA, reordered, BETA)).toBe(true);
    // Members the receiver does not know about are still covered.
    expect(await verifyMessage(resolver, ALPHA, { ...wire(keepalive), extra: 1 }, BETA)).toBe(false);
  });

  it("only accepts timestamps close to now", () => {
    const now = Date.now();
    expect(isFresh(new Date(now).toISOString(), now)).toBe(true);
    expect(isFresh(new Date(now - MAX_MESSAGE_SKEW_MS - 1000).toISOString(), now)).toBe(false);
    expect(isFresh(new Date(now + MAX_MESSAGE_SKEW_MS + 1000).toISOString(), now)).toBe(false);
    expect(isFresh("not a date", now)).toBe(false);
  });
});

describe("filterImportedPrefixes", () => {
  const ann = (prefix: string, originDid = BETA): RouteAnnouncement => ({
    prefix, originDid, pathVector: [originDid], preference: 100, originSignature: "",
  });

  it("imports only CIDRs agreed on the link", () => {
    expect(
      filterImportedPrefixes(
        [ann("10.2.0.0/24"), ann("0.0.0.0/0"), ann("10.0.0.0/8"), ann("192.168.0.0/24")],
        ["10.2.0.0/24"],
        BETA,
      ),
    ).toEqual(["10.2.0.0/24"]);
  });

  it("drops routes the peer does not originate, and duplicates", () => {
    expect(
      filterImportedPrefixes(
        [ann("10.2.0.0/24", MALLORY), ann("10.3.0.0/24"), ann("10.3.0.0/24")],
        ["10.2.0.0/24", "10.3.0.0/24"],
        BETA,
      ),
    ).toEqual(["10.3.0.0/24"]);
  });

  it("imports nothing when nothing was announced", () => {
    expect(filterImportedPrefixes(undefined, ["10.2.0.0/24"], BETA)).toEqual([]);
  });
});

describe("CFP challenge response is domain-separated", () => {
  async function handshakeUpToChallenge() {
    const aCb = await callbacksFor(alpha, []);
    const bCb = await callbacksFor(beta, []);
    const hello = await initiateHello(createHandshake(ALPHA), BETA, "peer", [], ["route-exchange"], aCb);
    const challenge = await handleHello(createHandshake(BETA), wire(hello.message), [], ["route-exchange"], bCb);
    if (!challenge.ok) throw new Error(challenge.error);
    return { aCb, bCb, hello, challenge };
  }

  it("signs a typed, audience-bound wrapper rather than the bare nonce", async () => {
    const { aCb, hello, challenge } = await handshakeUpToChallenge();
    const commit = await handleChallenge(hello.state, wire(challenge.message), aCb);
    if (!commit.ok) throw new Error(commit.error);
    const sig = commit.message.challengeSignature;
    const nonce = challenge.message.nonce;
    expect(await aCb.verifySignature(ALPHA, nonce, sig)).toBe(false);
    expect(await aCb.verifySignature(ALPHA, challengeResponsePayload(nonce, ALPHA, BETA), sig)).toBe(true);
  });

  it("refuses to answer a challenge whose nonce is not a 32-byte base64url value", async () => {
    const { aCb, hello, challenge } = await handshakeUpToChallenge();
    for (const nonce of ['{"type":"LINK_REVOKE"}', "short", generateHolderChallenge().nonce + "x"]) {
      const result = await handleChallenge(hello.state, { ...wire(challenge.message), nonce }, aCb);
      expect(result.ok).toBe(false);
    }
  });

  it("a holder-binding challenge passed off as a CFP nonce yields no usable holder proof", async () => {
    // Mallory obtains a holder-binding challenge naming ALPHA's DID and relays
    // its nonce to ALPHA as a CFP challenge.
    const holderChallenge = generateHolderChallenge(60);
    const { aCb, hello, challenge } = await handshakeUpToChallenge();
    const commit = await handleChallenge(
      hello.state, { ...wire(challenge.message), nonce: holderChallenge.nonce }, aCb,
    );
    if (!commit.ok) throw new Error(commit.error);
    const proof = await verifyHolderBinding(
      { nonce: holderChallenge.nonce, signature: commit.message.challengeSignature, did: ALPHA },
      holderChallenge,
      resolver,
    );
    expect(proof.valid).toBe(false);
  });

  it("a holder-binding proof does not answer a CFP challenge", async () => {
    const { bCb, hello, challenge } = await handshakeUpToChallenge();
    const aCb = await callbacksFor(alpha, []);
    const commit = await handleChallenge(hello.state, wire(challenge.message), aCb);
    if (!commit.ok) throw new Error(commit.error);
    // Replace the response with ALPHA's signature over the bare nonce (a holder-binding proof).
    const bareProof = await alpha.sign(challenge.message.nonce);
    const unsigned = { ...wire(commit.message), challengeSignature: bareProof, signature: undefined };
    const forged = { ...unsigned, signature: await alpha.sign(signedPayload(unsigned, BETA)) };
    const result = await handleCommit(challenge.state, wire(forged), bCb);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("nonce signature");
  });

  it("rejects a COMMIT whose routes were altered after signing", async () => {
    const { bCb, hello, challenge } = await handshakeUpToChallenge();
    const aCb = await callbacksFor(alpha, ["10.1.0.0/24"]);
    const commit = await handleChallenge(hello.state, wire(challenge.message), aCb);
    if (!commit.ok) throw new Error(commit.error);
    const tampered = { ...wire(commit.message), initialRoutes: [] };
    const result = await handleCommit(challenge.state, tampered, bCb);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("COMMIT signature");
  });

  it("rejects a COMMIT from a collective other than the one challenged", async () => {
    const { bCb, hello, challenge } = await handshakeUpToChallenge();
    const mCb = await callbacksFor(mallory, []);
    const commit = await handleChallenge(
      { ...hello.state, localDid: MALLORY }, wire(challenge.message), mCb,
    );
    if (!commit.ok) throw new Error(commit.error);
    const result = await handleCommit(challenge.state, wire(commit.message), bCb);
    expect(result.ok).toBe(false);
  });
});

describe("filterImportedPrefixes containment", () => {
  const ann = (prefix: string, originDid = BETA): RouteAnnouncement => ({
    prefix, originDid, pathVector: [originDid], preference: 100, originSignature: "",
  });

  it("accepts more-specific prefixes inside an agreed CIDR, never wider ones", () => {
    expect(
      filterImportedPrefixes(
        [ann("10.2.0.128/25"), ann("10.2.0.0/16"), ann("10.2.1.0/24"), ann("10.2.0.5/24")],
        ["10.2.0.0/24"],
        BETA,
      ).sort(),
    ).toEqual(["10.2.0.0/24", "10.2.0.128/25"]);
  });

  it("imports nothing with an empty agreed list, and never a default route", () => {
    expect(filterImportedPrefixes([ann("10.2.0.0/24"), ann("0.0.0.0/0")], [], BETA)).toEqual([]);
    expect(filterImportedPrefixes([ann("0.0.0.0/0"), ann("::/0")], ["0.0.0.0/0", "::/0"], BETA)).toEqual([]);
  });

  it("drops unparseable prefixes", () => {
    expect(filterImportedPrefixes([ann("10.2.0.0/24x"), ann("garbage")], ["10.2.0.0/24"], BETA)).toEqual([]);
  });
});
