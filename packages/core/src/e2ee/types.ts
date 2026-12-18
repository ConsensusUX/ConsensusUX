/**
 * E2EE types for ConsensusUX MLS integration.
 *
 * All byte arrays are MLS protocol messages (KeyPackages, Welcome,
 * Commits, ApplicationMessages) produced by OpenMLS via mls-ts.
 * The server never sees plaintext — only these opaque blobs.
 */

/** Serialised MLS KeyPackage. Published so others can add this member to a group. */
export type SerializedKeyPackage = Uint8Array;

/** Serialised MLS Welcome message. Sent to a new member so they can join. */
export type SerializedWelcome = Uint8Array;

/** Serialised MLS ratchet tree. Sent alongside Welcome for the joiner to verify membership. */
export type SerializedRatchetTree = Uint8Array;

/** Serialised MLS Commit or Proposal. Distributed to existing group members. */
export type SerializedHandshake = Uint8Array;

/** Serialised MLS ApplicationMessage (ciphertext). */
export type SerializedCiphertext = Uint8Array;

/** Result of adding a member to an MLS group. */
export interface AddMemberResult {
  /** Send to the new member so they can join. */
  welcome: SerializedWelcome;
  /** Send alongside welcome for the joiner. */
  ratchetTree: SerializedRatchetTree;
  /** Distribute to all existing members (apply before commit). */
  proposal: SerializedHandshake;
  /** Distribute to all existing members (apply after proposal). */
  commit: SerializedHandshake;
}

/**
 * A ConsensusUX message envelope.
 *
 * Judgment numeric values are plaintext for server-side scoring.
 * Everything else is encrypted.
 */
export interface MessageEnvelope {
  /** MLS-encrypted content (message text, reasoning, etc.). */
  ciphertext: SerializedCiphertext;
  /** Plaintext judgment value (0/1 binary or 1-10 degrees). Null for non-judgment messages. */
  judgmentValue: number | null;
  /** Plaintext judgment type. Null for non-judgment messages. */
  judgmentType: "binary" | "degrees" | null;
  /** Plaintext reference to the message being judged. Null for non-judgment messages. */
  targetMessageId: string | null;
}

/**
 * Delivery Service interface.
 *
 * The server implements this to store KeyPackages, order Commits,
 * and relay Welcome messages. It never sees epoch secrets or plaintext.
 */
export interface DeliveryService {
  /** Store a KeyPackage for a user in a group so others can add them. */
  publishKeyPackage(
    userId: string,
    groupId: string,
    keyPackage: SerializedKeyPackage,
  ): Promise<void>;

  /** Fetch and consume a KeyPackage for a user (used when adding them to a group). */
  fetchKeyPackage(
    userId: string,
    groupId: string,
  ): Promise<SerializedKeyPackage | null>;

  /** Distribute a Welcome + ratchet tree to a newly added member. */
  sendWelcome(
    recipientUserId: string,
    groupId: string,
    welcome: SerializedWelcome,
    ratchetTree: SerializedRatchetTree,
  ): Promise<void>;

  /** Distribute a handshake message (Proposal or Commit) to all group members. */
  broadcastHandshake(
    groupId: string,
    senderUserId: string,
    message: SerializedHandshake,
  ): Promise<void>;

  /** Distribute an encrypted application message to all group members. */
  broadcastMessage(
    groupId: string,
    senderUserId: string,
    envelope: MessageEnvelope,
  ): Promise<void>;
}

/**
 * Client-side storage adapter for persisting MLS group state.
 *
 * mls-ts's MlsClient.open() accepts a storage adapter.
 * This interface defines what ConsensusUX needs.
 *
 * SECURITY: Implementations MUST encrypt snapshots before writing to
 * persistent storage. MLS state contains private signing keys and
 * epoch secrets. Use platform-specific secure key storage for the
 * wrapping key:
 * - iOS: Keychain Services
 * - Android: AndroidKeyStore
 * - Browser: SubtleCrypto with password-derived key
 *
 * The in-memory Map adapter in tests is NOT safe for production.
 */
export interface E2EEStorageAdapter {
  /** Load a snapshot for a client identity. Returns null if none exists. */
  load(clientId: string): Promise<Uint8Array | null>;
  /** Persist a snapshot for a client identity. */
  save(clientId: string, snapshot: Uint8Array): Promise<void>;
  /** Delete all stored state for a client identity. */
  clear(clientId: string): Promise<void>;
}
