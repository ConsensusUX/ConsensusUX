import { MlsClient, type Group } from "mls-ts";
import type {
  AddMemberResult,
  E2EEStorageAdapter,
  MessageEnvelope,
  SerializedCiphertext,
  SerializedKeyPackage,
  SerializedRatchetTree,
  SerializedWelcome,
} from "./types.js";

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

/**
 * ConsensusUX E2EE client.
 *
 * Wraps mls-ts with group-scoped identity and hybrid plaintext/ciphertext
 * message envelopes for judgment scoring.
 *
 * Each instance represents one user's device within one group.
 * Per-group identity isolation: a separate credential per group,
 * no cross-group linkage.
 *
 * LIMITATION (mls-ts 0.1.0): The underlying WASM bindings do not yet
 * expose member removal or self-update (key rotation). Until they do,
 * `leaveGroup` only clears local state — it does NOT cryptographically
 * exclude the leaving member from future epochs.
 */
export class ConsensusE2EEClient {
  private client: MlsClient;
  private adapter: E2EEStorageAdapter | null;
  private groups: Map<string, Group> = new Map();
  private leftGroups: Set<string> = new Set();

  private constructor(
    client: MlsClient,
    adapter: E2EEStorageAdapter | null = null,
  ) {
    this.client = client;
    this.adapter = adapter;
  }

  /**
   * Create an in-memory client (for tests or ephemeral sessions).
   * @param identity - Group-scoped identity string (e.g. group-scoped username)
   */
  static create(identity: string): ConsensusE2EEClient {
    return new ConsensusE2EEClient(new MlsClient(identity));
  }

  /**
   * Open a persistent client, restoring prior state or starting fresh.
   * @param identity - Group-scoped identity string
   * @param adapter - Storage adapter for persisting MLS state
   */
  static async open(
    identity: string,
    adapter: E2EEStorageAdapter,
  ): Promise<ConsensusE2EEClient> {
    const mlsAdapter = {
      load: (key: string) => adapter.load(key),
      save: (key: string, data: Uint8Array) => adapter.save(key, data),
    };
    const client = await MlsClient.open(identity, mlsAdapter);
    return new ConsensusE2EEClient(client, adapter);
  }

  /**
   * Generate a KeyPackage to publish so others can add this client to a group.
   * In the QR onboarding flow, this is generated after scanning the QR code.
   */
  generateKeyPackage(): SerializedKeyPackage {
    return this.client.keyPackage();
  }

  /**
   * Create a new MLS group (e.g. when creating a new chat).
   * The creator is the sole member until others are added.
   */
  createGroup(groupId: string): void {
    const group = this.client.createGroup(groupId);
    this.groups.set(groupId, group);
  }

  /**
   * Add a member to a group using their published KeyPackage.
   * Returns the Welcome + handshake messages to distribute.
   */
  addMember(
    groupId: string,
    memberKeyPackage: SerializedKeyPackage,
  ): AddMemberResult {
    const group = this.getGroup(groupId);
    const result = group.add(memberKeyPackage);
    return {
      welcome: result.welcome,
      ratchetTree: result.ratchetTree,
      proposal: result.proposal,
      commit: result.commit,
    };
  }

  /**
   * Join a group from a Welcome message (received after being added).
   */
  joinGroup(
    groupId: string,
    welcome: SerializedWelcome,
    ratchetTree: SerializedRatchetTree,
  ): void {
    const group = this.client.joinGroup(welcome, ratchetTree, groupId);
    this.groups.set(groupId, group);
  }

  /**
   * Leave a group: release the WASM handle and clear local state.
   *
   * LIMITATION: This only clears local state. mls-ts 0.1.0 does not
   * expose MLS remove proposals, so the leaving member is NOT
   * cryptographically excluded from future epochs. Other members
   * should re-create the group to achieve true forward secrecy
   * after a member departure.
   */
  leaveGroup(groupId: string): void {
    const group = this.groups.get(groupId);
    if (group) {
      group.free();
      this.groups.delete(groupId);
    }
    this.leftGroups.add(groupId);
  }

  /**
   * Encrypt a regular (non-judgment) message and wrap it in a MessageEnvelope.
   */
  encryptMessage(groupId: string, plaintext: string): MessageEnvelope {
    return {
      ciphertext: this.encryptRaw(groupId, plaintext),
      judgmentValue: null,
      judgmentType: null,
      targetMessageId: null,
    };
  }

  /**
   * Encrypt and wrap a judgment message.
   * The judgment value stays plaintext for server-side scoring.
   * The reasoning text is encrypted.
   *
   * @throws {RangeError} if judgmentValue is out of range
   * @throws {Error} if targetMessageId is not a valid UUID
   */
  encryptJudgment(
    groupId: string,
    reasoning: string,
    judgmentValue: number,
    judgmentType: "binary" | "degrees",
    targetMessageId: string,
  ): MessageEnvelope {
    validateJudgmentValue(judgmentValue, judgmentType);

    if (!UUID_RE.test(targetMessageId)) {
      throw new Error("targetMessageId must be a valid UUID");
    }

    return {
      ciphertext: this.encryptRaw(groupId, reasoning),
      judgmentValue,
      judgmentType,
      targetMessageId,
    };
  }

  /**
   * Decrypt a received message.
   * Returns null for handshake messages (Proposals/Commits) which are
   * processed but produce no plaintext.
   */
  decrypt(groupId: string, ciphertext: SerializedCiphertext): string | null {
    const group = this.getGroup(groupId);
    return group.receiveText(ciphertext);
  }

  /**
   * Process a received handshake message (Proposal or Commit).
   * These advance the group's epoch but produce no plaintext.
   */
  processHandshake(groupId: string, message: Uint8Array): void {
    const group = this.getGroup(groupId);
    group.receive(message);
  }

  /**
   * Export the current ratchet tree (needed when adding new members).
   */
  exportRatchetTree(groupId: string): SerializedRatchetTree {
    const group = this.getGroup(groupId);
    return group.exportRatchetTree();
  }

  /**
   * Persist the client's current state (persistent clients only).
   */
  async save(): Promise<void> {
    await this.client.save();
  }

  /**
   * Clear all persisted state for this client. Use when a user
   * needs to wipe their cryptographic material (e.g. device handoff,
   * emergency data destruction).
   */
  async clearState(identity: string): Promise<void> {
    if (this.adapter) {
      await this.adapter.clear(identity);
    }
    for (const group of this.groups.values()) {
      group.free();
    }
    this.groups.clear();
    this.leftGroups.clear();
  }

  /**
   * Check if this client is a member of a group.
   */
  hasGroup(groupId: string): boolean {
    if (this.leftGroups.has(groupId)) return false;
    return this.groups.has(groupId) || this.client.group(groupId) != null;
  }

  /**
   * Release all WASM handles. Call on shutdown or when discarding
   * the client.
   */
  destroy(): void {
    for (const [, group] of this.groups) {
      group.free();
    }
    this.groups.clear();
    this.client.free();
  }

  private encryptRaw(groupId: string, plaintext: string): SerializedCiphertext {
    const group = this.getGroup(groupId);
    return group.send(plaintext);
  }

  private getGroup(groupId: string): Group {
    let group = this.groups.get(groupId);
    if (!group) {
      group = this.client.group(groupId) ?? undefined;
      if (group) {
        this.groups.set(groupId, group);
      }
    }
    if (!group) {
      throw new Error("Not a member of the requested group");
    }
    return group;
  }
}
