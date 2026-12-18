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

const DOMAIN = "consensusux.test";
const textEncoder = new TextEncoder();

let commitBundles: CommitBundle[] = [];

/**
 * TEST-ONLY transport. Accumulates bundles in memory for assertions.
 * Production MlsTransport MUST forward bundles to the delivery service
 * immediately and NOT retain copies.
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

    const lastBundle = commitBundles[commitBundles.length - 1];
    expect(lastBundle).toBeDefined();
    expect(lastBundle?.welcome).toBeDefined();
    await bob.joinFromWelcome(lastBundle?.welcome);

    const envelope = await alice.encryptMessage("group-1", "hello bob");
    const plaintext = await bob.decrypt("group-1", envelope.ciphertext);
    expect(plaintext).toBe("hello bob");
  });

  it("encrypts judgment with plaintext value and encrypted reasoning", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-1");
    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-1", [bobKp]);
    const bundle = commitBundles[commitBundles.length - 1];
    expect(bundle?.welcome).toBeDefined();
    await bob.joinFromWelcome(bundle?.welcome);

    const envelope = await alice.encryptJudgment(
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

    const decryptedReasoning = await bob.decrypt(
      "group-1",
      envelope.ciphertext,
    );
    expect(decryptedReasoning).toBe("I strongly agree because...");
  });

  it("removes a member and they cannot decrypt subsequent messages", async () => {
    const alice = await createTestClient();
    const bob = await createTestClient();

    await alice.createGroup("group-rm");

    // Get members before adding bob — only alice
    const beforeAdd = await alice.getMemberClientIds("group-rm");
    expect(beforeAdd.length).toBe(1);

    const bobKp = await bob.generateKeyPackage();
    await alice.addMembers("group-rm", [bobKp]);
    const addBundle = commitBundles[commitBundles.length - 1];
    expect(addBundle?.welcome).toBeDefined();
    await bob.joinFromWelcome(addBundle?.welcome);

    // Verify bob can decrypt before removal
    const before = await alice.encryptMessage("group-rm", "before removal");
    expect(await bob.decrypt("group-rm", before.ciphertext)).toBe(
      "before removal",
    );

    // Get members after adding bob — find bob by exclusion
    const afterAdd = await alice.getMemberClientIds("group-rm");
    expect(afterAdd.length).toBe(2);

    // Identify bob's client ID using the equals() method
    const aliceId = beforeAdd[0] as { equals(other: unknown): boolean };
    const bobClientId = afterAdd.find(
      (id) => !aliceId.equals(id),
    );
    expect(bobClientId).toBeDefined();

    await alice.removeMembers("group-rm", [bobClientId]);

    // Alice sends a message after bob is removed
    const after = await alice.encryptMessage("group-rm", "after removal");

    // Bob cannot decrypt — the epoch has advanced
    await expect(
      bob.decrypt("group-rm", after.ciphertext),
    ).rejects.toThrow();
  });

  it("wipes a group locally", async () => {
    const alice = await createTestClient();
    await alice.createGroup("temp");
    expect(await alice.hasGroup("temp")).toBe(true);

    await alice.wipeGroup("temp");
    expect(await alice.hasGroup("temp")).toBe(false);
  });

  it("rotates key material", async () => {
    const alice = await createTestClient();
    await alice.createGroup("group-1");
    await alice.updateKeyMaterial("group-1");
  });

  it("commits pending proposals without error", async () => {
    const alice = await createTestClient();
    await alice.createGroup("group-cp");
    await alice.commitPending("group-cp");
  });

  it("encryptMessage wraps in a MessageEnvelope with null judgment fields", async () => {
    const alice = await createTestClient();
    await alice.createGroup("g");

    const envelope = await alice.encryptMessage("g", "hello");
    expect(envelope.judgmentValue).toBeNull();
    expect(envelope.judgmentType).toBeNull();
    expect(envelope.targetMessageId).toBeNull();
    expect(envelope.ciphertext).toBeInstanceOf(Uint8Array);
  });

  it("throws after destroy", async () => {
    const client = await createTestClient();
    client.destroy();
    await expect(client.createGroup("x")).rejects.toThrow("destroyed");
    // double destroy is safe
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

    it("rejects NaN judgment value", async () => {
      const alice = await createTestClient();
      await alice.createGroup("g");
      await expect(
        alice.encryptJudgment("g", "reason", NaN, "degrees", uuid),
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
