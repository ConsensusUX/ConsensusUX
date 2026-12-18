/**
 * This module uses types from @wireapp/core-crypto but does NOT import
 * the module directly. The CoreCrypto instance and related objects are
 * injected via factory methods. This allows tests to use the native
 * Node.js build while production uses the browser WASM build.
 */
import type { MessageEnvelope, SerializedCiphertext, SerializedKeyPackage } from "./types.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateJudgmentValue(
  value: number,
  type: "binary" | "degrees",
): void {
  if (type === "binary") {
    if (value !== 0 && value !== 1) {
      throw new RangeError(
        `Binary judgment value must be 0 or 1, got ${String(value)}`,
      );
    }
  } else {
    if (!Number.isInteger(value) || value < 1 || value > 10) {
      throw new RangeError(
        `Degrees judgment value must be integer 1-10, got ${String(value)}`,
      );
    }
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface CoreCryptoLike {
  transaction<R>(callback: (ctx: CoreCryptoContextLike) => Promise<R>): Promise<R>;
  findCredentials(filters: Record<string, unknown>): Promise<CredentialRefLike[]>;
  uniffiDestroy(): void;
}

export interface CoreCryptoContextLike {
  mlsInit(clientId: unknown, transport: unknown): Promise<void>;
  addCredential(credential: unknown): Promise<CredentialRefLike>;
  generateKeyPackage(credentialRef: CredentialRefLike, lifetime?: number): Promise<KeyPackageLike>;
  createConversation(convId: unknown, credRef: CredentialRefLike, externalSender?: unknown): Promise<void>;
  addClientsToConversation(convId: unknown, kps: unknown[]): Promise<void>;
  removeClientsFromConversation(convId: unknown, clients: unknown[]): Promise<void>;
  updateKeyingMaterial(convId: unknown): Promise<void>;
  processWelcomeMessage(welcome: unknown): Promise<ConversationIdLike>;
  encryptMessage(convId: unknown, message: Uint8Array): Promise<Uint8Array>;
  decryptMessage(convId: unknown, payload: Uint8Array): Promise<unknown>;
  conversationExists(convId: unknown): Promise<boolean>;
  wipeConversation(convId: unknown): Promise<void>;
  commitPendingProposals(convId: unknown): Promise<void>;
  getClientIds(convId: unknown): Promise<unknown[]>;
}

export interface CredentialRefLike {
  uniffiDestroy?(): void;
}

export interface KeyPackageLike {
  serialize(): Promise<Uint8Array>;
}

export interface ConversationIdLike {
  asyncToString?(): Promise<string>;
  toString?(): string;
}

/**
 * Factory functions for creating core-crypto objects.
 *
 * SECURITY: This factory is a TRUSTED COMPONENT. It has full access
 * to plaintext and key material. Implementations MUST:
 * - Use only @wireapp/core-crypto or @wireapp/core-crypto-native
 * - Never log, copy, or transmit plaintext or key material
 * - Never wrap CoreCrypto in a proxy that intercepts operations
 *
 * The application MUST NOT accept factory implementations from
 * untrusted sources (plugins, user code, dynamic imports).
 */
export interface CoreCryptoFactory {
  createDatabase(): Promise<unknown>;
  createCoreCrypto(db: unknown): Promise<CoreCryptoLike>;
  createClientId(userUuid: string, deviceId: string, domain: string): Promise<unknown>;
  createCredential(cipherSuite: unknown, clientId: unknown): Promise<unknown>;
  createConversationId(groupId: string): Promise<unknown>;
  createKeyPackage(bytes: Uint8Array): Promise<unknown>;
  defaultCipherSuite(): Promise<unknown>;
  isApplicationMessage(decrypted: unknown): boolean;
  getPlaintext(decrypted: unknown): Uint8Array;
}

/**
 * ConsensusUX E2EE client.
 *
 * Wraps @wireapp/core-crypto (OpenMLS, GPL-3.0) with group-scoped
 * identity and hybrid plaintext/ciphertext message envelopes for
 * judgment scoring.
 *
 * All mutations happen inside atomic transactions — if any operation
 * fails, the keystore rolls back automatically.
 *
 * Per-group identity isolation: a separate credential per group,
 * no cross-group linkage.
 */
export class ConsensusE2EEClient {
  private cc: CoreCryptoLike;
  private factory: CoreCryptoFactory;
  private destroyed = false;

  private constructor(cc: CoreCryptoLike, factory: CoreCryptoFactory) {
    this.cc = cc;
    this.factory = Object.freeze({ ...factory });
  }

  static async create(
    userUuid: string,
    deviceId: string,
    domain: string,
    transport: unknown,
    factory: CoreCryptoFactory,
  ): Promise<ConsensusE2EEClient> {
    const db = await factory.createDatabase();
    const cc = await factory.createCoreCrypto(db);
    const clientId = await factory.createClientId(userUuid, deviceId, domain);
    const cipherSuite = await factory.defaultCipherSuite();
    const credential = await factory.createCredential(cipherSuite, clientId);

    await cc.transaction(async (ctx) => {
      await ctx.mlsInit(clientId, transport);
      await ctx.addCredential(credential);
    });

    return new ConsensusE2EEClient(cc, factory);
  }

  async generateKeyPackage(): Promise<SerializedKeyPackage> {
    this.assertAlive();
    const cred = await this.getCredential();
    const kp = await this.cc.transaction((ctx) =>
      ctx.generateKeyPackage(cred),
    );
    return await kp.serialize();
  }

  async createGroup(groupId: string): Promise<void> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    const cred = await this.getCredential();
    await this.cc.transaction((ctx) =>
      ctx.createConversation(convId, cred),
    );
  }

  async addMembers(
    groupId: string,
    keyPackages: SerializedKeyPackage[],
  ): Promise<void> {
    this.assertAlive();
    if (keyPackages.length === 0) {
      throw new Error("addMembers requires at least one KeyPackage");
    }
    const convId = await this.resolveConvId(groupId);
    const kps = await Promise.all(
      keyPackages.map((bytes) => this.factory.createKeyPackage(bytes)),
    );
    await this.cc.transaction((ctx) =>
      ctx.addClientsToConversation(convId, kps),
    );
  }

  async removeMembers(groupId: string, clientIds: unknown[]): Promise<void> {
    this.assertAlive();
    if (clientIds.length === 0) {
      throw new Error("removeMembers requires at least one client ID");
    }
    const convId = await this.resolveConvId(groupId);
    await this.cc.transaction((ctx) =>
      ctx.removeClientsFromConversation(convId, clientIds),
    );
  }

  async updateKeyMaterial(groupId: string): Promise<void> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    await this.cc.transaction((ctx) => ctx.updateKeyingMaterial(convId));
  }

  async joinFromWelcome(welcome: unknown): Promise<string> {
    this.assertAlive();
    const convId = await this.cc.transaction((ctx) =>
      ctx.processWelcomeMessage(welcome),
    );
    if (convId.asyncToString) {
      return await convId.asyncToString();
    }
    const str = convId.toString?.();
    if (!str) {
      throw new Error("Failed to extract conversation ID from Welcome message");
    }
    return str;
  }

  async encryptMessage(
    groupId: string,
    plaintext: string,
  ): Promise<MessageEnvelope> {
    this.assertAlive();
    const ciphertext = await this.encryptRaw(groupId, plaintext);
    return {
      ciphertext,
      judgmentValue: null,
      judgmentType: null,
      targetMessageId: null,
    };
  }

  /**
   * Encrypt a judgment message. The judgment value stays plaintext
   * for server-side scoring. The reasoning text is encrypted.
   *
   * SECURITY: Server-side scoring MUST re-validate judgmentValue
   * and judgmentType before incorporating into scores. Client-side
   * validation is defense-in-depth, not the trust boundary.
   *
   * @throws {RangeError} if judgmentValue is out of range
   * @throws {Error} if targetMessageId is not a valid UUID
   */
  async encryptJudgment(
    groupId: string,
    reasoning: string,
    judgmentValue: number,
    judgmentType: "binary" | "degrees",
    targetMessageId: string,
  ): Promise<MessageEnvelope> {
    this.assertAlive();
    validateJudgmentValue(judgmentValue, judgmentType);

    if (!UUID_RE.test(targetMessageId)) {
      throw new Error("targetMessageId must be a valid UUID");
    }

    const ciphertext = await this.encryptRaw(groupId, reasoning);
    return {
      ciphertext,
      judgmentValue,
      judgmentType,
      targetMessageId,
    };
  }

  async decrypt(
    groupId: string,
    ciphertext: SerializedCiphertext,
  ): Promise<string | null> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    const result = await this.cc.transaction((ctx) =>
      ctx.decryptMessage(convId, ciphertext),
    );
    if (this.factory.isApplicationMessage(result)) {
      const plainBytes = this.factory.getPlaintext(result);
      if (!(plainBytes instanceof Uint8Array)) {
        throw new TypeError("getPlaintext must return Uint8Array");
      }
      return textDecoder.decode(plainBytes);
    }
    return null;
  }

  async hasGroup(groupId: string): Promise<boolean> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    return await this.cc.transaction((ctx) => ctx.conversationExists(convId));
  }

  async wipeGroup(groupId: string): Promise<void> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    await this.cc.transaction((ctx) => ctx.wipeConversation(convId));
  }

  async commitPending(groupId: string): Promise<void> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    await this.cc.transaction((ctx) => ctx.commitPendingProposals(convId));
  }

  async getMemberClientIds(groupId: string): Promise<unknown[]> {
    this.assertAlive();
    const convId = await this.resolveConvId(groupId);
    return await this.cc.transaction((ctx) => ctx.getClientIds(convId));
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cc.uniffiDestroy();
  }

  private assertAlive(): void {
    if (this.destroyed) {
      throw new Error("ConsensusE2EEClient has been destroyed");
    }
  }

  private async getCredential(): Promise<CredentialRefLike> {
    const creds = await this.cc.findCredentials({});
    const cred = creds[0];
    if (!cred) {
      throw new Error("No credentials available — was the client initialized?");
    }
    return cred;
  }

  private async resolveConvId(groupId: string): Promise<unknown> {
    if (!groupId || groupId.trim().length === 0) {
      throw new Error("groupId must be a non-empty string");
    }
    return this.factory.createConversationId(groupId);
  }

  private async encryptRaw(
    groupId: string,
    plaintext: string,
  ): Promise<SerializedCiphertext> {
    const convId = await this.resolveConvId(groupId);
    return await this.cc.transaction((ctx) =>
      ctx.encryptMessage(convId, textEncoder.encode(plaintext)),
    );
  }
}
