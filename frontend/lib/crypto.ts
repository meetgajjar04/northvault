/**
 * Northvault client-side end-to-end encryption (WebCrypto only).
 *
 * Key hierarchy
 * -------------
 *   passphrase --PBKDF2-SHA256--> KEK --AES-256-GCM--> wraps Vault Master Key (VMK)
 *   VMK --AES-256-GCM--> wraps a random per-file key (FK)
 *   FK  --AES-256-GCM--> encrypts file contents AND the encrypted metadata JSON
 *
 * The server only ever receives: the wrapped VMK, per-file envelopes, and raw
 * ciphertext. Passphrases, key material, file names, MIME types and file bytes
 * never leave this module in plaintext.
 *
 * Every AES-GCM operation uses a random 96-bit IV and a fixed domain-separation
 * constant as additional authenticated data, so ciphertexts from one purpose
 * can never be replayed as another.
 */

import type {
  FileEnvelope,
  RenamePayload,
  VaultFileMetadata,
  VaultInfo,
  VaultKeyPayload,
} from "./types";

type Bytes = Uint8Array<ArrayBuffer>;

export const KDF_ALGORITHM = "PBKDF2-SHA256" as const;
export const WRAP_ALGORITHM = "AES-256-GCM" as const;
export const DEFAULT_KDF_ITERATIONS = 600_000;
export const MIN_KDF_ITERATIONS = 600_000;
export const MAX_KDF_ITERATIONS = 2_000_000;

export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;
export const WRAPPED_KEY_BYTES = KEY_BYTES + GCM_TAG_BYTES;

/** Matches the server-side FileEnvelope limits. */
export const MAX_METADATA_CIPHERTEXT_BYTES = 2304;
export const MAX_METADATA_PLAINTEXT_BYTES = MAX_METADATA_CIPHERTEXT_BYTES - GCM_TAG_BYTES;

/** Longest encrypted file name accepted by the client (bytes in metadata JSON). */
export const MAX_FILENAME_LENGTH = 180;
export const MAX_MIME_TYPE_LENGTH = 160;

/** Hard ceiling for a single encrypted file (WebCrypto AES-GCM is one-shot). */
export const MAX_VAULT_FILE_BYTES = 100 * 1024 * 1024;

export const MIN_VAULT_PASSPHRASE_LENGTH = 12;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

// Domain-separation constants (AAD). Never change these without versioning.
const AAD_VAULT_KEY = encoder.encode("northvault:vault-key:v1");
const AAD_FILE_KEY = encoder.encode("northvault:file-key:v1");
const AAD_FILE_CONTENT = encoder.encode("northvault:file-content:v1");
const AAD_FILE_METADATA = encoder.encode("northvault:file-metadata:v1");

/** Thrown for anything the user can act on (wrong passphrase, corrupt data). */
export class VaultCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultCryptoError";
  }
}

/* ------------------------------------------------------------- utilities */

function subtle(): SubtleCrypto {
  const api = globalThis.crypto?.subtle;
  if (!api) {
    throw new VaultCryptoError(
      "This browser cannot encrypt files securely. Open Northvault over HTTPS in a current browser.",
    );
  }
  return api;
}

export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Strict standard base64 decoder; rejects non-canonical input. */
export function fromBase64(value: string, field = "value"): Bytes {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) {
    throw new VaultCryptoError(`The encrypted ${field} is malformed.`);
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new VaultCryptoError(`The encrypted ${field} is malformed.`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  if (toBase64(out) !== value) {
    throw new VaultCryptoError(`The encrypted ${field} is malformed.`);
  }
  return out;
}

/** Unpadded base64url, as used by the X-Vault-Envelope header. */
export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strict unpadded base64url decoder. */
export function fromBase64Url(value: string, field = "value"): Bytes {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new VaultCryptoError(`The encrypted ${field} is malformed.`);
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new VaultCryptoError(`The encrypted ${field} is malformed.`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  if (toBase64Url(out) !== value) {
    throw new VaultCryptoError(`The encrypted ${field} is malformed.`);
  }
  return out;
}

/* --------------------------------------------------------------- AES-GCM */

async function importAesKey(raw: Bytes, extractable: boolean): Promise<CryptoKey> {
  return subtle().importKey("raw", raw, { name: "AES-GCM" }, extractable, ["encrypt", "decrypt"]);
}

async function aesEncrypt(
  key: CryptoKey,
  iv: Bytes,
  plaintext: Bytes,
  additionalData: Bytes,
): Promise<Bytes> {
  const buffer = await subtle().encrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key,
    plaintext,
  );
  return new Uint8Array(buffer);
}

async function aesDecrypt(
  key: CryptoKey,
  iv: Bytes,
  ciphertext: Bytes,
  additionalData: Bytes,
): Promise<Bytes> {
  const buffer = await subtle().decrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key,
    ciphertext,
  );
  return new Uint8Array(buffer);
}

/* -------------------------------------------------------------- vault key */

function assertPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
    throw new VaultCryptoError(
      `Use a vault passphrase of at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`,
    );
  }
}

function assertIterations(iterations: number): void {
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_KDF_ITERATIONS ||
    iterations > MAX_KDF_ITERATIONS
  ) {
    throw new VaultCryptoError("The vault key derivation settings are not supported.");
  }
}

async function deriveKek(passphrase: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  assertIterations(iterations);
  const baseKey = await subtle().importKey(
    "raw",
    encoder.encode(passphrase.normalize("NFC")),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle().deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface CreatedVault {
  /** Extractable VMK, held only in memory while the vault is unlocked. */
  vaultKey: CryptoKey;
  envelope: VaultKeyPayload;
}

/** Create a brand new vault: random VMK wrapped by a passphrase-derived KEK. */
export async function createVault(
  passphrase: string,
  iterations: number = DEFAULT_KDF_ITERATIONS,
): Promise<CreatedVault> {
  assertPassphrase(passphrase);
  assertIterations(iterations);
  const vmkRaw = randomBytes(KEY_BYTES);
  const vaultKey = await importAesKey(vmkRaw, true);
  const envelope = await wrapVaultKey(vaultKey, passphrase, iterations);
  vmkRaw.fill(0);
  return { vaultKey, envelope };
}

/** Wrap an existing VMK under a new passphrase (setup or passphrase change). */
export async function wrapVaultKey(
  vaultKey: CryptoKey,
  passphrase: string,
  iterations: number = DEFAULT_KDF_ITERATIONS,
): Promise<VaultKeyPayload> {
  assertPassphrase(passphrase);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const kek = await deriveKek(passphrase, salt, iterations);
  const raw = new Uint8Array(await subtle().exportKey("raw", vaultKey));
  if (raw.byteLength !== KEY_BYTES) {
    throw new VaultCryptoError("The vault key has an unexpected length.");
  }
  try {
    const wrapped = await aesEncrypt(kek, iv, raw, AAD_VAULT_KEY);
    return {
      kdf_algorithm: KDF_ALGORITHM,
      kdf_salt: toBase64(salt),
      kdf_iterations: iterations,
      wrap_algorithm: WRAP_ALGORITHM,
      wrapped_key: toBase64(wrapped),
      wrap_iv: toBase64(iv),
    };
  } finally {
    raw.fill(0);
  }
}

type VaultKeySource = Pick<
  VaultInfo,
  "kdf_salt" | "kdf_iterations" | "wrapped_key" | "wrap_iv" | "kdf_algorithm" | "wrap_algorithm"
>;

/** Derive the KEK from the passphrase and unwrap the VMK. */
export async function unlockVault(passphrase: string, source: VaultKeySource): Promise<CryptoKey> {
  if (
    !source.kdf_salt ||
    !source.kdf_iterations ||
    !source.wrapped_key ||
    !source.wrap_iv ||
    (source.kdf_algorithm && source.kdf_algorithm !== KDF_ALGORITHM) ||
    (source.wrap_algorithm && source.wrap_algorithm !== WRAP_ALGORITHM)
  ) {
    throw new VaultCryptoError("Your vault key material is incomplete.");
  }
  const salt = fromBase64(source.kdf_salt, "salt");
  const iv = fromBase64(source.wrap_iv, "initialization vector");
  const wrapped = fromBase64(source.wrapped_key, "vault key");
  if (salt.byteLength !== SALT_BYTES || iv.byteLength !== IV_BYTES || wrapped.byteLength !== WRAPPED_KEY_BYTES) {
    throw new VaultCryptoError("Your vault key material is malformed.");
  }

  const kek = await deriveKek(passphrase, salt, source.kdf_iterations);
  let raw: Bytes;
  try {
    raw = await aesDecrypt(kek, iv, wrapped, AAD_VAULT_KEY);
  } catch {
    throw new VaultCryptoError("That passphrase could not unlock your vault. Check it and try again.");
  }
  if (raw.byteLength !== KEY_BYTES) {
    raw.fill(0);
    throw new VaultCryptoError("Your vault key material is malformed.");
  }
  try {
    return await importAesKey(raw, true);
  } finally {
    raw.fill(0);
  }
}

/* ------------------------------------------------------------ file crypto */

/** Private, validated plaintext metadata shape. */
function parseMetadata(value: unknown): VaultFileMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VaultCryptoError("This file's encrypted metadata is malformed.");
  }
  const record = value as Record<string, unknown>;
  const { name, type, size } = record;
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_FILENAME_LENGTH) {
    throw new VaultCryptoError("This file's encrypted metadata is malformed.");
  }
  if (typeof type !== "string" || type.length === 0 || type.length > MAX_MIME_TYPE_LENGTH) {
    throw new VaultCryptoError("This file's encrypted metadata is malformed.");
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
    throw new VaultCryptoError("This file's encrypted metadata is malformed.");
  }
  return { name, type, size };
}

/** Validate an envelope received from the API (shape + decoded byte lengths). */
export function parseFileEnvelope(value: unknown): FileEnvelope {
  if (typeof value !== "object" || value === null) {
    throw new VaultCryptoError("The file envelope is missing.");
  }
  const record = value as Record<string, unknown>;
  if (record.v !== 1 || record.alg !== WRAP_ALGORITHM) {
    throw new VaultCryptoError("This file uses an envelope version this app does not understand.");
  }
  const fields = ["key_wrap", "key_iv", "content_iv", "metadata_iv", "metadata_ct"] as const;
  for (const field of fields) {
    if (typeof record[field] !== "string" || record[field].length === 0) {
      throw new VaultCryptoError("The file envelope is incomplete.");
    }
  }
  const envelope: FileEnvelope = {
    v: 1,
    alg: WRAP_ALGORITHM,
    key_wrap: record.key_wrap as string,
    key_iv: record.key_iv as string,
    content_iv: record.content_iv as string,
    metadata_iv: record.metadata_iv as string,
    metadata_ct: record.metadata_ct as string,
  };
  const keyWrap = fromBase64(envelope.key_wrap, "file key");
  const keyIv = fromBase64(envelope.key_iv, "key IV");
  const contentIv = fromBase64(envelope.content_iv, "content IV");
  const metadataIv = fromBase64(envelope.metadata_iv, "metadata IV");
  const metadataCt = fromBase64(envelope.metadata_ct, "metadata");
  if (
    keyWrap.byteLength !== WRAPPED_KEY_BYTES ||
    keyIv.byteLength !== IV_BYTES ||
    contentIv.byteLength !== IV_BYTES ||
    metadataIv.byteLength !== IV_BYTES ||
    metadataCt.byteLength < GCM_TAG_BYTES + 2 ||
    metadataCt.byteLength > MAX_METADATA_CIPHERTEXT_BYTES
  ) {
    throw new VaultCryptoError("The file envelope is malformed.");
  }
  return envelope;
}

export interface OpenedEnvelope {
  fileKey: CryptoKey;
  metadata: VaultFileMetadata;
}

/** Unwrap the per-file key and decrypt its metadata. */
export async function openEnvelope(vaultKey: CryptoKey, envelope: FileEnvelope): Promise<OpenedEnvelope> {
  const keyWrap = fromBase64(envelope.key_wrap, "file key");
  const keyIv = fromBase64(envelope.key_iv, "key IV");
  const metadataIv = fromBase64(envelope.metadata_iv, "metadata IV");
  const metadataCt = fromBase64(envelope.metadata_ct, "metadata");

  let fileKeyRaw: Bytes;
  try {
    fileKeyRaw = await aesDecrypt(vaultKey, keyIv, keyWrap, AAD_FILE_KEY);
  } catch {
    throw new VaultCryptoError(
      "This file cannot be unlocked with the current vault key. It may belong to a different vault.",
    );
  }
  if (fileKeyRaw.byteLength !== KEY_BYTES) {
    fileKeyRaw.fill(0);
    throw new VaultCryptoError("The encrypted file key is malformed.");
  }

  let metadataBytes: Bytes;
  const fileKey = await importAesKey(fileKeyRaw, false);
  fileKeyRaw.fill(0);
  try {
    metadataBytes = await aesDecrypt(fileKey, metadataIv, metadataCt, AAD_FILE_METADATA);
  } catch {
    throw new VaultCryptoError("This file's encrypted metadata failed its integrity check.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(metadataBytes));
  } catch {
    throw new VaultCryptoError("This file's encrypted metadata is malformed.");
  }
  return { fileKey, metadata: parseMetadata(parsed) };
}

/** Encrypt metadata with the file's own key. Returns fields for PATCH /files/{id}. */
export async function sealFileMetadata(
  fileKey: CryptoKey,
  metadata: VaultFileMetadata,
): Promise<RenamePayload> {
  const clean = parseMetadata(metadata);
  const plaintext = encoder.encode(JSON.stringify(clean));
  if (plaintext.byteLength > MAX_METADATA_PLAINTEXT_BYTES) {
    throw new VaultCryptoError("That file name is too long to encrypt. Choose a shorter name.");
  }
  const iv = randomBytes(IV_BYTES);
  const ciphertext = await aesEncrypt(fileKey, iv, plaintext, AAD_FILE_METADATA);
  if (ciphertext.byteLength > MAX_METADATA_CIPHERTEXT_BYTES) {
    throw new VaultCryptoError("That file name is too long to encrypt. Choose a shorter name.");
  }
  return { metadata_iv: toBase64(iv), metadata_ct: toBase64(ciphertext) };
}

export interface EncryptedFile {
  ciphertext: Bytes;
  envelope: FileEnvelope;
  metadata: VaultFileMetadata;
}

/** Encrypt a file's bytes and metadata under the vault key. */
export async function encryptFile(
  vaultKey: CryptoKey,
  data: Bytes,
  meta: { name: string; type: string },
): Promise<EncryptedFile> {
  const metadata = parseMetadata({ name: meta.name, type: meta.type || "application/octet-stream", size: data.byteLength });

  const fileKeyRaw = randomBytes(KEY_BYTES);
  const keyIv = randomBytes(IV_BYTES);
  const contentIv = randomBytes(IV_BYTES);
  let keyWrap: Bytes;
  let secretKey: CryptoKey;
  try {
    secretKey = await importAesKey(fileKeyRaw, false);
    keyWrap = await aesEncrypt(vaultKey, keyIv, fileKeyRaw, AAD_FILE_KEY);
  } finally {
    fileKeyRaw.fill(0);
  }
  const sealed = await sealFileMetadata(secretKey, metadata);
  const ciphertext = await aesEncrypt(secretKey, contentIv, data, AAD_FILE_CONTENT);

  const envelope: FileEnvelope = {
    v: 1,
    alg: WRAP_ALGORITHM,
    key_wrap: toBase64(keyWrap),
    key_iv: toBase64(keyIv),
    content_iv: toBase64(contentIv),
    metadata_iv: sealed.metadata_iv,
    metadata_ct: sealed.metadata_ct,
  };
  return { ciphertext, envelope, metadata };
}

export interface DecryptedFile {
  data: Bytes;
  metadata: VaultFileMetadata;
}

/** Decrypt ciphertext downloaded from the API and verify its metadata size. */
export async function decryptFile(
  vaultKey: CryptoKey,
  envelope: FileEnvelope,
  ciphertext: Bytes,
): Promise<DecryptedFile> {
  const { fileKey, metadata } = await openEnvelope(vaultKey, envelope);
  if (ciphertext.byteLength !== metadata.size + GCM_TAG_BYTES) {
    throw new VaultCryptoError("The encrypted file is incomplete or has been altered.");
  }
  const contentIv = fromBase64(envelope.content_iv, "content IV");
  let data: Bytes;
  try {
    data = await aesDecrypt(fileKey, contentIv, ciphertext, AAD_FILE_CONTENT);
  } catch {
    throw new VaultCryptoError("This file failed its integrity check and could not be decrypted.");
  }
  if (data.byteLength !== metadata.size) {
    throw new VaultCryptoError("This file failed its integrity check and could not be decrypted.");
  }
  return { data, metadata };
}

/* ---------------------------------------------------- envelope HTTP header */

/** Canonical X-Vault-Envelope header value (unpadded base64url of JSON). */
export function encodeEnvelopeHeader(envelope: FileEnvelope): string {
  const json = JSON.stringify({
    alg: envelope.alg,
    content_iv: envelope.content_iv,
    key_iv: envelope.key_iv,
    key_wrap: envelope.key_wrap,
    metadata_ct: envelope.metadata_ct,
    metadata_iv: envelope.metadata_iv,
    v: envelope.v,
  });
  return toBase64Url(encoder.encode(json));
}

/** Decode the X-Vault-Envelope response header into a validated envelope. */
export function decodeEnvelopeHeader(header: string | null): FileEnvelope {
  if (!header) {
    throw new VaultCryptoError("The server response did not include the file envelope.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(fromBase64Url(header, "envelope")));
  } catch (error) {
    if (error instanceof VaultCryptoError) throw error;
    throw new VaultCryptoError("The file envelope is malformed.");
  }
  return parseFileEnvelope(parsed);
}
