import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  CoreCrypto,
  Database,
  ClientId,
  ConversationId,
  Credential,
  KeyPackage,
  Uuid,
  DeviceId,
  DecryptedMessage,
  cipherSuiteDefault,
  type MlsTransport,
  type CommitBundle,
  type HistorySecret,
  type MlsTransportData,
} from "@wireapp/core-crypto-native";
import { ConsensusE2EEClient, type CoreCryptoFactory } from "./client";
import type { SerializedCiphertext } from "./types";

const DOMAIN = "consensusux.test";
const textEncoder = new TextEncoder();

let commitBundles: CommitBundle[] = [];

/**
 * TEST-ONLY transport. Accumulates bundles in memory for assertions.
 * Production MlsTransport MUST forward bundles to the delivery service
 * immediately and NOT retain copies — see DeliveryService in types.ts.
 */
const transport: MlsTransport = {
  async sendCommitBundle(bundle: CommitBundle) {
    commitBundles.push(bundle);
  },
  async prepareForTransport(secret: HistorySecret): Promise<MlsTransportData> {
    return await secret.clientId.copyBytes();
  },
};

function randomHexDeviceId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const nativeFactory: CoreCryptoFactory = {
  async createDatabase() {
    return await Database.inMemory();
  },
  async createCoreCrypto(db) {
    return await CoreCrypto.new(
      db as Database,
    ) as unknown as import("./client").CoreCryptoLike;
  },
  async createClientId(userUuid, deviceId, domain) {
    const userId = new Uuid(userUuid);
    const devId = DeviceId.fromHexString(deviceId);
    return new ClientId(userId, devId, domain);
  },
  async createCredential(cipherSuite, clientId) {
    return await Credential.basic(
      cipherSuite as Awaited<ReturnType<typeof cipherSuiteDefault>>,
      clientId as ClientId,
    );
  },
  async createConversationId(groupId) {
    return new ConversationId(textEncoder.encode(groupId));
  },
  async createKeyPackage(bytes) {
    return new KeyPackage(bytes);
  },
  async defaultCipherSuite() {
    return await cipherSuiteDefault();
  },
  isApplicationMessage(decrypted) {
    return DecryptedMessage.ApplicationMessage.instanceOf(decrypted);
  },
  getPlaintext(decrypted) {
    const msg = decrypted as { inner?: { plaintext?: unknown } };
    const plaintext = msg.inner?.plaintext;
    if (!(plaintext instanceof Uint8Array)) {
      throw new Error(
        "Unexpected DecryptedMessage structure — check core-crypto version",
      );
    }
    return plaintext;
  },
};

const clients: ConsensusE2EEClient[] = [];

function trackClient(c: ConsensusE2EEClient): ConsensusE2EEClient {
  clients.push(c);
  return c;
}

async function createTestClient(): Promise<ConsensusE2EEClient> {
  const uuid = crypto.randomUUID();
  const deviceId = randomHexDeviceId();
  return trackClient(
    await ConsensusE2EEClient.create(
      uuid,
      deviceId,
      DOMAIN,
      transport,
      nativeFactory,
    ),
  );
}

function lastWelcome(): unknown {
  const bundle = commitBundles[commitBundles.length - 1];
  if (!bundle?.welcome) {
    throw new Error("No welcome in last commit bundle");
  }
  return bundle.welcome;
}

function lastCommit(): Uint8Array {
  const bundle = commitBundles[commitBundles.length - 1];
  if (!bundle?.commit) {
    throw new Error("No commit in last commit bundle");
  }
  return bundle.commit as Uint8Array;
}

describe("ConsensusE2EEClient", () => {
  beforeEach(() => {
    commitBundles = [];
  });

  afterEach(() => {
    for (const c of clients) {
      c.destroy();
    }
    clients.length = 0;
  });

  it("creates an in-memory client", async () => {
    const client = await createTestClient();
    expect(client).toBeDefined();
  });

  it("generates a KeyPackage", async () => {
    const client = await createTestClient();
    const kp = await client.generateKeyPackage();
    expect(kp).toBeInstanceOf(Uint8Array);
    expect(kp.length).toBeGreaterThan(0);
  });

  it("creates a group", async () => {
    const client = await createTestClient();
    await client.createGroup("test-group");
    const has = await client.hasGroup("test-group");
    expect(has).toBe(true);
  });

  it("adds a member and both can exchange messages", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-1");

    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-1", [bobKp]);
    await bob.joinFromWelcome(lastWelcome());

    const envelope = await alice.encryptMessage("group-1", "hello bob");
    const result = await bob.decrypt("group-1", envelope.ciphertext);
    expect(result).toEqual({ kind: "plaintext", text: "hello bob" });
  });

  it("encrypts judgment with plaintext value and encrypted reasoning", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-1");
    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-1", [bobKp]);
    await bob.joinFromWelcome(lastWelcome());

    const envelope = await alice.encryptJudgment(
      "group-1",
      "I strongly agree because...",
      2,
      "degrees",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );

    expect(envelope.kind).toBe("judgment");
    if (envelope.kind === "judgment") {
      expect(envelope.judgmentValue).toBe(2);
      expect(envelope.judgmentType).toBe("degrees");
      expect(envelope.targetMessageId).toBe(
        "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      );
    }
    expect(envelope.ciphertext).toBeInstanceOf(Uint8Array);

    const result = await bob.decrypt("group-1", envelope.ciphertext);
    expect(result).toEqual({
      kind: "plaintext",
      text: "I strongly agree because...",
    });
  });

  it("removes a member and they cannot decrypt subsequent messages", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-rm");

    const beforeAdd = await alice.getMemberClientIds("group-rm");
    expect(beforeAdd.length).toBe(1);

    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-rm", [bobKp]);
    await bob.joinFromWelcome(lastWelcome());

    const before = await alice.encryptMessage("group-rm", "before removal");
    const beforeResult = await bob.decrypt("group-rm", before.ciphertext);
    expect(beforeResult).toEqual({ kind: "plaintext", text: "before removal" });

    const afterAdd = await alice.getMemberClientIds("group-rm");
    expect(afterAdd.length).toBe(2);

    const aliceId = beforeAdd[0];
    if (!aliceId) {
      throw new Error("No alice ID found in group");
    }
    const bobClientId = afterAdd.find((id) => !aliceId.equals(id));
    if (!bobClientId) {
      throw new Error("Could not identify bob's client ID");
    }

    await alice.removeMembers("group-rm", [bobClientId]);

    const after = await alice.encryptMessage("group-rm", "after removal");

    await expect(
      bob.decrypt("group-rm", after.ciphertext),
    ).rejects.toThrow();
  });

  it("supports 3-member groups with fan-out encryption", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();
    const carol = await createTestClient();

    await alice.createGroup("group-3");

    // Add bob
    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-3", [bobKp]);
    await bob.joinFromWelcome(lastWelcome());

    // Add carol — bob must process the commit to stay in sync
    const carolKp = await carol.generateKeyPackage();
    await alice.addMembers("group-3", [carolKp]);
    const addCarolCommit = lastCommit();
    await carol.joinFromWelcome(lastWelcome());
    // Bob processes the commit as a protocol message
    const bobCommitResult = await bob.decrypt(
      "group-3",
      addCarolCommit as SerializedCiphertext,
    );
    expect(bobCommitResult.kind).toBe("protocol");

    // All three can exchange messages
    const env1 = await alice.encryptMessage("group-3", "from alice");
    expect(await bob.decrypt("group-3", env1.ciphertext)).toEqual({
      kind: "plaintext",
      text: "from alice",
    });
    expect(await carol.decrypt("group-3", env1.ciphertext)).toEqual({
      kind: "plaintext",
      text: "from alice",
    });

    expect((await alice.getMemberClientIds("group-3")).length).toBe(3);
  });

  it("rotates key material and messages remain decryptable", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-rot");
    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-rot", [bobKp]);
    await bob.joinFromWelcome(lastWelcome());

    // Rotate alice's key material
    await alice.updateKeyMaterial("group-rot");
    const rotateCommit = lastCommit();
    // Bob processes the rotation commit
    await bob.decrypt("group-rot", rotateCommit as SerializedCiphertext);

    // Messages still work after rotation
    const envelope = await alice.encryptMessage("group-rot", "post-rotation");
    const result = await bob.decrypt("group-rot", envelope.ciphertext);
    expect(result).toEqual({ kind: "plaintext", text: "post-rotation" });
  });

  it("decrypt returns protocol for commit messages", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-proto");
    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-proto", [bobKp]);
    await bob.joinFromWelcome(lastWelcome());

    // Alice updates key material — generates a commit
    await alice.updateKeyMaterial("group-proto");
    const commit = lastCommit();

    // Bob decrypts the commit — should be protocol, not plaintext
    const result = await bob.decrypt(
      "group-proto",
      commit as SerializedCiphertext,
    );
    expect(result).toEqual({ kind: "protocol" });
  });

  it("wipes a group locally", async () => {
    const alice = await createTestClient();
    await alice.createGroup("temp");
    expect(await alice.hasGroup("temp")).toBe(true);

    await alice.wipeGroup("temp");
    expect(await alice.hasGroup("temp")).toBe(false);
  });

  it("commits pending proposals without error", async () => {
    const alice = await createTestClient();
    await alice.createGroup("group-cp");
    await alice.commitPending("group-cp");
  });

  it("encryptMessage produces a message-kind envelope", async () => {
    const alice = await createTestClient();
    await alice.createGroup("g");

    const envelope = await alice.encryptMessage("g", "hello");
    expect(envelope.kind).toBe("message");
    expect(envelope.ciphertext).toBeInstanceOf(Uint8Array);
    expect("judgmentValue" in envelope).toBe(false);
  });

  it("throws after destroy", async () => {
    const client = await createTestClient();
    client.destroy();
    await expect(client.createGroup("x")).rejects.toThrow("destroyed");
    client.destroy();
  });

  it("rejects addMembers with empty array", async () => {
    const alice = await createTestClient();
    await alice.createGroup("g");
    await expect(alice.addMembers("g", [])).rejects.toThrow(
      "at least one KeyPackage",
    );
  });

  it("rejects removeMembers with empty array", async () => {
    const alice = await createTestClient();
    await alice.createGroup("g");
    await expect(alice.removeMembers("g", [])).rejects.toThrow(
      "at least one client ID",
    );
  });

  it("rejects empty groupId", async () => {
    const alice = await createTestClient();
    await expect(alice.createGroup("")).rejects.toThrow(
      "groupId must be a non-empty string",
    );
  });

  it("rejects whitespace-only groupId", async () => {
    const alice = await createTestClient();
    await expect(alice.createGroup("   ")).rejects.toThrow(
      "groupId must be a non-empty string",
    );
  });

  it("rejects empty plaintext", async () => {
    const alice = await createTestClient();
    await alice.createGroup("g");
    await expect(alice.encryptMessage("g", "")).rejects.toThrow(
      "plaintext must not be empty",
    );
  });

  describe("judgment value validation", () => {
    const uuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

    it("rejects out-of-range degrees judgment", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", 11, "degrees", uuid),
      ).rejects.toThrow(RangeError);
    });

    it("rejects degrees judgment of 0", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", 0, "degrees", uuid),
      ).rejects.toThrow(RangeError);
    });

    it("rejects non-integer degrees judgment", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", 3.5, "degrees", uuid),
      ).rejects.toThrow(RangeError);
    });

    it("rejects binary judgment with value other than 0 or 1", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", 5, "binary", uuid),
      ).rejects.toThrow(RangeError);
    });

    it("rejects NaN degrees judgment", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", NaN, "degrees", uuid),
      ).rejects.toThrow(RangeError);
    });

    it("rejects NaN binary judgment", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", NaN, "binary", uuid),
      ).rejects.toThrow(RangeError);
    });

    it("rejects non-UUID targetMessageId", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", 5, "degrees", "not-a-uuid"),
      ).rejects.toThrow("targetMessageId must be a valid UUID");
    });
  });
});
