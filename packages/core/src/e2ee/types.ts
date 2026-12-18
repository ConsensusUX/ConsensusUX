/**
 * E2EE types for ConsensusUX MLS integration.
 *
 * All byte arrays are MLS protocol messages (KeyPackages, Welcome,
 * Commits, ApplicationMessages) produced by OpenMLS via
 * @wireapp/core-crypto. The server never sees plaintext — only
 * these opaque blobs.
 *
 * Serialized types use branded Uint8Array to prevent accidental
 * misuse (e.g. passing a KeyPackage where a Welcome is expected).
 * The brand is compile-time only — no runtime cost.
 */

declare const __brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [__brand]: B };

/** Serialised MLS KeyPackage. Published so others can add this member to a group. */
export type SerializedKeyPackage = Brand<Uint8Array, "KeyPackage">;

/** Serialised MLS Welcome message. Sent to a new member so they can join. */
export type SerializedWelcome = Brand<Uint8Array, "Welcome">;

/** Serialised MLS ratchet tree. Sent alongside Welcome for the joiner to verify membership. */
export type SerializedRatchetTree = Brand<Uint8Array, "RatchetTree">;

/** Serialised MLS Commit or Proposal. Distributed to existing group members. */
export type SerializedHandshake = Brand<Uint8Array, "Handshake">;

/** Serialised MLS ApplicationMessage (ciphertext). */
export type SerializedCiphertext = Brand<Uint8Array, "Ciphertext">;

/**
 * A ConsensusUX message envelope.
 *
 * Discriminated union: `kind` distinguishes plain messages from
 * judgments. Judgment numeric values are plaintext for server-side
 * scoring; everything else is encrypted.
 */
export type MessageEnvelope =
  | {
      kind: "message";
      /** MLS-encrypted content. */
      ciphertext: SerializedCiphertext;
    }
  | {
      kind: "judgment";
      /** MLS-encrypted reasoning text. */
      ciphertext: SerializedCiphertext;
      /** Plaintext judgment value (0/1 binary or 1-10 degrees). */
      judgmentValue: number;
      /** Plaintext judgment type. */
      judgmentType: "binary" | "degrees";
      /** Plaintext reference to the message being judged. */
      targetMessageId: string;
    };

/**
 * Result of decrypting an MLS message.
 *
 * Discriminated union so callers can distinguish application-layer
 * plaintext from protocol messages (commits, proposals) that the
 * MLS layer processes internally.
 */
export type DecryptResult =
  | { kind: "plaintext"; text: string }
  | { kind: "protocol" };

/**
 * Opaque reference to a member's client ID inside a group.
 *
 * Returned by getMemberClientIds(), accepted by removeMembers().
 * The underlying type differs between browser WASM and native Node.
 */
export interface ClientIdRef {
  equals(other: unknown): boolean;
}

/**
 * Delivery Service interface.
 *
 * The server implements this to store KeyPackages, order Commits,
 * and relay Welcome messages. It never sees epoch secrets or plaintext.
 *
 * SECURITY: Implementations MUST forward commit bundles immediately
 * and MUST NOT retain copies of Welcome messages or KeyPackages
 * beyond the delivery window.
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
 * @wireapp/core-crypto handles its own encrypted keystore (IndexedDB
 * with AES-256-GCM on WASM, SQLCipher on native). This interface is
 * for any additional application-level state that needs to persist
 * alongside the crypto state.
 *
 * SECURITY: Implementations MUST encrypt data before writing to
 * persistent storage. Use platform-specific secure key storage
 * for the wrapping key:
 * - iOS: Keychain Services
 * - Android: AndroidKeyStore
 * - Browser: SubtleCrypto with password-derived key
 * - Desktop (Electron): safeStorage API
 */
export interface E2EEStorageAdapter {
  /** Load a snapshot for a client identity. Returns null if none exists. */
  load(clientId: string): Promise<Uint8Array | null>;
  /** Persist a snapshot for a client identity. */
  save(clientId: string, snapshot: Uint8Array): Promise<void>;
  /** Delete all stored state for a client identity. */
  clear(clientId: string): Promise<void>;
}
