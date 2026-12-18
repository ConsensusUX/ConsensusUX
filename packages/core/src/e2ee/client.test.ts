import { describe, it, expect } from "vitest";
import { ConsensusE2EEClient } from "./client";
import type { E2EEStorageAdapter } from "./types";

describe("ConsensusE2EEClient", () => {
  it("creates an in-memory client", () => {
    const client = ConsensusE2EEClient.create("alice");
    expect(client).toBeDefined();
  });

  it("generates a KeyPackage", () => {
    const client = ConsensusE2EEClient.create("alice");
    const kp = client.generateKeyPackage();
    expect(kp).toBeInstanceOf(Uint8Array);
    expect(kp.length).toBeGreaterThan(0);
  });

  it("creates a group", () => {
    const client = ConsensusE2EEClient.create("alice");
    client.createGroup("test-group");
    expect(client.hasGroup("test-group")).toBe(true);
  });

  it("throws when accessing a group the client is not in", () => {
    const client = ConsensusE2EEClient.create("alice");
    expect(() => client.encryptMessage("nonexistent", "hello")).toThrow(
      "Not a member of the requested group",
    );
  });

  it("adds a member and produces Welcome + handshake", () => {
    const alice = ConsensusE2EEClient.create("alice");
    const bob = ConsensusE2EEClient.create("bob");

    alice.createGroup("group-1");
    const bobKp = bob.generateKeyPackage();
    const result = alice.addMember("group-1", bobKp);

    expect(result.welcome).toBeInstanceOf(Uint8Array);
    expect(result.ratchetTree).toBeInstanceOf(Uint8Array);
    expect(result.proposal).toBeInstanceOf(Uint8Array);
    expect(result.commit).toBeInstanceOf(Uint8Array);
  });

  it("bob joins from Welcome and both can exchange messages", () => {
    const alice = ConsensusE2EEClient.create("alice");
    const bob = ConsensusE2EEClient.create("bob");

    alice.createGroup("group-1");
    const bobKp = bob.generateKeyPackage();
    const addResult = alice.addMember("group-1", bobKp);

    bob.joinGroup("group-1", addResult.welcome, addResult.ratchetTree);
    expect(bob.hasGroup("group-1")).toBe(true);

    const envelope = alice.encryptMessage("group-1", "hello bob");
    const plaintext = bob.decrypt("group-1", envelope.ciphertext);
    expect(plaintext).toBe("hello bob");
  });

  it("encrypts judgment with plaintext value and encrypted reasoning", () => {
    const alice = ConsensusE2EEClient.create("alice");
    const bob = ConsensusE2EEClient.create("bob");

    alice.createGroup("group-1");
    const addResult = alice.addMember("group-1", bob.generateKeyPackage());
    bob.joinGroup("group-1", addResult.welcome, addResult.ratchetTree);

    const envelope = alice.encryptJudgment(
      "group-1",
      "I strongly agree because...",
      2,
      "degrees",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );

    expect(envelope.judgmentValue).toBe(2);
    expect(envelope.judgmentType).toBe("degrees");
    expect(envelope.targetMessageId).toBe(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );
    expect(envelope.ciphertext).toBeInstanceOf(Uint8Array);

    const decryptedReasoning = bob.decrypt("group-1", envelope.ciphertext);
    expect(decryptedReasoning).toBe("I strongly agree because...");
  });

  it("supports persistent client via storage adapter", async () => {
    const store = new Map<string, Uint8Array>();
    // WARNING: unencrypted adapter — test only, not safe for production
    const adapter: E2EEStorageAdapter = {
      load: async (id) => store.get(id) ?? null,
      save: async (id, data) => {
        store.set(id, data);
      },
      clear: async (id) => {
        store.delete(id);
      },
    };

    const client = await ConsensusE2EEClient.open("alice", adapter);
    expect(client).toBeDefined();
    client.createGroup("persistent-group");
    await client.save();

    expect(store.has("alice")).toBe(true);

    await client.clearState("alice");
    expect(store.has("alice")).toBe(false);
  });

  it("three-member group: all members can decrypt", () => {
    const alice = ConsensusE2EEClient.create("alice");
    const bob = ConsensusE2EEClient.create("bob");
    const charlie = ConsensusE2EEClient.create("charlie");

    alice.createGroup("trio");

    const addBob = alice.addMember("trio", bob.generateKeyPackage());
    bob.joinGroup("trio", addBob.welcome, addBob.ratchetTree);

    const addCharlie = alice.addMember("trio", charlie.generateKeyPackage());
    charlie.joinGroup("trio", addCharlie.welcome, addCharlie.ratchetTree);

    bob.processHandshake("trio", addCharlie.proposal);
    bob.processHandshake("trio", addCharlie.commit);

    const envelope = alice.encryptMessage("trio", "hello everyone");
    expect(bob.decrypt("trio", envelope.ciphertext)).toBe("hello everyone");
    expect(charlie.decrypt("trio", envelope.ciphertext)).toBe(
      "hello everyone",
    );
  });

  describe("judgment value validation", () => {
    let alice: ConsensusE2EEClient;
    const uuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

    function setup(): void {
      alice = ConsensusE2EEClient.create("alice");
      alice.createGroup("g");
    }

    it("rejects out-of-range degrees judgment", () => {
      setup();
      expect(() =>
        alice.encryptJudgment("g", "reason", 11, "degrees", uuid),
      ).toThrow(RangeError);
    });

    it("rejects degrees judgment of 0", () => {
      setup();
      expect(() =>
        alice.encryptJudgment("g", "reason", 0, "degrees", uuid),
      ).toThrow(RangeError);
    });

    it("rejects non-integer degrees judgment", () => {
      setup();
      expect(() =>
        alice.encryptJudgment("g", "reason", 3.5, "degrees", uuid),
      ).toThrow(RangeError);
    });

    it("rejects binary judgment with value other than 0 or 1", () => {
      setup();
      expect(() =>
        alice.encryptJudgment("g", "reason", 5, "binary", uuid),
      ).toThrow(RangeError);
    });

    it("rejects NaN judgment value", () => {
      setup();
      expect(() =>
        alice.encryptJudgment("g", "reason", NaN, "degrees", uuid),
      ).toThrow(RangeError);
    });

    it("rejects non-UUID targetMessageId", () => {
      setup();
      expect(() =>
        alice.encryptJudgment("g", "reason", 5, "degrees", "not-a-uuid"),
      ).toThrow("targetMessageId must be a valid UUID");
    });

    it("accepts valid degrees range boundaries", () => {
      setup();
      const bob = ConsensusE2EEClient.create("bob");
      const addResult = alice.addMember("g", bob.generateKeyPackage());
      bob.joinGroup("g", addResult.welcome, addResult.ratchetTree);

      expect(() =>
        alice.encryptJudgment("g", "low end", 1, "degrees", uuid),
      ).not.toThrow();
      expect(() =>
        alice.encryptJudgment("g", "high end", 10, "degrees", uuid),
      ).not.toThrow();
    });
  });

  it("leaveGroup clears local state", () => {
    const alice = ConsensusE2EEClient.create("alice");
    alice.createGroup("temp-group");
    expect(alice.hasGroup("temp-group")).toBe(true);

    alice.leaveGroup("temp-group");
    expect(alice.hasGroup("temp-group")).toBe(false);
  });

  it("encryptMessage wraps in a MessageEnvelope with null judgment fields", () => {
    const alice = ConsensusE2EEClient.create("alice");
    alice.createGroup("g");

    const envelope = alice.encryptMessage("g", "hello");
    expect(envelope.judgmentValue).toBeNull();
    expect(envelope.judgmentType).toBeNull();
    expect(envelope.targetMessageId).toBeNull();
    expect(envelope.ciphertext).toBeInstanceOf(Uint8Array);
  });
});
