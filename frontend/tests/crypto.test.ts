import { describe, expect, it } from "vitest";

import {
  createVault,
  decodeEnvelopeHeader,
  decryptFile,
  encodeEnvelopeHeader,
  encryptFile,
  fromBase64,
  fromBase64Url,
  openEnvelope,
  parseFileEnvelope,
  sealFileMetadata,
  toBase64,
  toBase64Url,
  unlockVault,
  VaultCryptoError,
  wrapVaultKey,
} from "@/lib/crypto";
import type { FileEnvelope, VaultKeyPayload } from "@/lib/types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function makeVault(passphrase = "correct horse battery staple") {
  const created = await createVault(passphrase);
  return { ...created, passphrase };
}

describe("base64 helpers", () => {
  it("round-trips canonical standard base64", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const encoded = toBase64(bytes);
    expect(encoded).toBe("AAEC+vv8/f7/");
    expect(Array.from(fromBase64(encoded))).toEqual(Array.from(bytes));
    expect(() => fromBase64("")).toThrow(VaultCryptoError);
  });

  it("rejects non-canonical, padded-wrong and invalid standard base64", () => {
    expect(() => fromBase64("AAEC+vz9/v8")).toThrow(VaultCryptoError); // missing padding
    expect(() => fromBase64("AAEC+vz9_v8=")).toThrow(VaultCryptoError); // url alphabet
    expect(() => fromBase64("AB==")).toThrow(VaultCryptoError); // non-zero trailing bits
    expect(() => fromBase64("not base64!")).toThrow(VaultCryptoError);
    expect(() => fromBase64("")).toThrow(VaultCryptoError);
  });

  it("round-trips unpadded base64url for headers", () => {
    const bytes = new Uint8Array([251, 255, 190, 0, 1, 2]);
    const encoded = toBase64Url(bytes);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encoded).not.toContain("=");
    expect(Array.from(fromBase64Url(encoded))).toEqual(Array.from(bytes));
  });

  it("rejects malformed base64url", () => {
    expect(() => fromBase64Url("abc=")).toThrow(VaultCryptoError);
    expect(() => fromBase64Url("a+b/")).toThrow(VaultCryptoError);
    expect(() => fromBase64Url("")).toThrow(VaultCryptoError);
    expect(() => fromBase64Url("A")).toThrow(VaultCryptoError); // 6 bits cannot encode a byte
    expect(() => fromBase64Url("AB")).toThrow(VaultCryptoError); // non-zero trailing bits
  });
});

describe("vault key lifecycle", () => {
  it("creates a wrapped vault key with the documented envelope shape", async () => {
    const { envelope } = await makeVault();
    expect(envelope.kdf_algorithm).toBe("PBKDF2-SHA256");
    expect(envelope.wrap_algorithm).toBe("AES-256-GCM");
    expect(envelope.kdf_iterations).toBe(600_000);
    expect(fromBase64(envelope.kdf_salt).byteLength).toBe(16);
    expect(fromBase64(envelope.wrap_iv).byteLength).toBe(12);
    expect(fromBase64(envelope.wrapped_key).byteLength).toBe(48);
  });

  it("unwraps the same vault key with the right passphrase", async () => {
    const { vaultKey, envelope, passphrase } = await makeVault();
    const unlocked = await unlockVault(passphrase, envelope);

    // Encrypt with the original key, decrypt with the unlocked copy.
    const encrypted = await encryptFile(vaultKey, encoder.encode("hello vault"), {
      name: "note.txt",
      type: "text/plain",
    });
    const decrypted = await decryptFile(unlocked, encrypted.envelope, encrypted.ciphertext);
    expect(decoder.decode(decrypted.data)).toBe("hello vault");
  });

  it("rejects the wrong passphrase", async () => {
    const { envelope } = await makeVault();
    await expect(unlockVault("not the right passphrase", envelope)).rejects.toBeInstanceOf(
      VaultCryptoError,
    );
  });

  it("rejects passphrases shorter than 12 characters", async () => {
    await expect(createVault("short")).rejects.toBeInstanceOf(VaultCryptoError);
  });

  it("rejects unsupported iteration counts", async () => {
    await expect(createVault("long enough passphrase", 1000)).rejects.toBeInstanceOf(
      VaultCryptoError,
    );
  });

  it("rejects tampered wrapped key material", async () => {
    const { envelope } = await makeVault();
    const wrapped = fromBase64(envelope.wrapped_key);
    wrapped[0] = (wrapped[0] ?? 0) ^ 0xff;
    await expect(
      unlockVault("correct horse battery staple", { ...envelope, wrapped_key: toBase64(wrapped) }),
    ).rejects.toBeInstanceOf(VaultCryptoError);
  });

  it("re-wraps the same vault key under a new passphrase", async () => {
    const { vaultKey, passphrase } = await makeVault();
    const rewrapped: VaultKeyPayload = await wrapVaultKey(vaultKey, "a brand new passphrase!");
    expect(rewrapped.wrapped_key).not.toBe(
      // New salt and IV mean new ciphertext for the same key.
      (await wrapVaultKey(vaultKey, "a brand new passphrase!")).wrapped_key,
    );

    const unlockedNew = await unlockVault("a brand new passphrase!", rewrapped);
    // The old passphrase no longer unlocks the re-wrapped key.
    await expect(unlockVault(passphrase, rewrapped)).rejects.toBeInstanceOf(VaultCryptoError);

    const encrypted = await encryptFile(vaultKey, encoder.encode("rotation check"), {
      name: "rotation.txt",
      type: "text/plain",
    });
    const viaNew = await decryptFile(unlockedNew, encrypted.envelope, encrypted.ciphertext);
    expect(decoder.decode(viaNew.data)).toBe("rotation check");
  });
});

describe("file encryption", () => {
  it("round-trips arbitrary binary content and metadata", async () => {
    const { vaultKey } = await makeVault();
    const data = new Uint8Array(64 * 1024);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + 7) % 256;

    const encrypted = await encryptFile(vaultKey, data, {
      name: "Quarterly report — Q4 (final).pdf",
      type: "application/pdf",
    });
    expect(encrypted.ciphertext.byteLength).toBe(data.byteLength + 16);
    expect(encrypted.envelope.v).toBe(1);
    expect(encrypted.envelope.alg).toBe("AES-256-GCM");
    expect(encrypted.metadata).toEqual({
      name: "Quarterly report — Q4 (final).pdf",
      type: "application/pdf",
      size: data.byteLength,
    });
    // Ciphertext must not contain the plaintext header.
    expect(Array.from(encrypted.ciphertext.subarray(0, 16))).not.toEqual(Array.from(data.subarray(0, 16)));

    const decrypted = await decryptFile(vaultKey, encrypted.envelope, encrypted.ciphertext);
    expect(decrypted.data.byteLength).toBe(data.byteLength);
    expect(Array.from(decrypted.data.subarray(0, 256))).toEqual(Array.from(data.subarray(0, 256)));
    expect(Array.from(decrypted.data.subarray(-256))).toEqual(Array.from(data.subarray(-256)));
    expect(decrypted.metadata).toEqual(encrypted.metadata);
  });

  it("encrypts empty files and empty metadata edge cases", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, new Uint8Array(0), {
      name: "empty",
      type: "application/octet-stream",
    });
    expect(encrypted.ciphertext.byteLength).toBe(16);
    const decrypted = await decryptFile(vaultKey, encrypted.envelope, encrypted.ciphertext);
    expect(decrypted.data.byteLength).toBe(0);
    expect(decrypted.metadata.size).toBe(0);
  });

  it("uses a fresh file key and IV for every upload", async () => {
    const { vaultKey } = await makeVault();
    const data = encoder.encode("identical plaintext");
    const first = await encryptFile(vaultKey, data, { name: "a.txt", type: "text/plain" });
    const second = await encryptFile(vaultKey, data, { name: "a.txt", type: "text/plain" });
    expect(first.envelope.key_wrap).not.toBe(second.envelope.key_wrap);
    expect(first.envelope.content_iv).not.toBe(second.envelope.content_iv);
    expect(toBase64(first.ciphertext)).not.toBe(toBase64(second.ciphertext));
  });

  it("never stores the file name or MIME type in the envelope in plaintext", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("x"), {
      name: "Passport Scan.pdf",
      type: "application/pdf",
    });
    const serialized = JSON.stringify(encrypted.envelope);
    expect(serialized).not.toContain("Passport");
    expect(serialized).not.toContain("pdf");
  });

  it("detects ciphertext tampering", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("integrity matters"), {
      name: "doc.txt",
      type: "text/plain",
    });
    const tampered = encrypted.ciphertext.slice();
    tampered[3] = (tampered[3] ?? 0) ^ 0x01;
    await expect(decryptFile(vaultKey, encrypted.envelope, tampered)).rejects.toBeInstanceOf(
      VaultCryptoError,
    );
  });

  it("detects truncated ciphertext", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("integrity matters"), {
      name: "doc.txt",
      type: "text/plain",
    });
    await expect(
      decryptFile(vaultKey, encrypted.envelope, encrypted.ciphertext.subarray(0, 8)),
    ).rejects.toBeInstanceOf(VaultCryptoError);
  });

  it("refuses to decrypt with a different vault key", async () => {
    const first = await makeVault();
    const second = await makeVault();
    const encrypted = await encryptFile(first.vaultKey, encoder.encode("mine"), {
      name: "mine.txt",
      type: "text/plain",
    });
    await expect(
      decryptFile(second.vaultKey, encrypted.envelope, encrypted.ciphertext),
    ).rejects.toBeInstanceOf(VaultCryptoError);
  });

  it("refuses a content IV swapped from another file (AAD / key separation)", async () => {
    const { vaultKey } = await makeVault();
    const a = await encryptFile(vaultKey, encoder.encode("aaaa"), { name: "a.txt", type: "text/plain" });
    const b = await encryptFile(vaultKey, encoder.encode("bbbb"), { name: "b.txt", type: "text/plain" });
    const mixed: FileEnvelope = { ...a.envelope, content_iv: b.envelope.content_iv };
    await expect(decryptFile(vaultKey, mixed, a.ciphertext)).rejects.toBeInstanceOf(VaultCryptoError);
  });

  it("rejects oversized metadata before encryption", async () => {
    const { vaultKey } = await makeVault();
    await expect(
      encryptFile(vaultKey, encoder.encode("x"), {
        name: "😀".repeat(100), // 400 UTF-8 bytes
        type: "text/plain",
      }),
    ).rejects.toBeInstanceOf(VaultCryptoError);
    await expect(
      encryptFile(vaultKey, encoder.encode("x"), { name: "", type: "text/plain" }),
    ).rejects.toBeInstanceOf(VaultCryptoError);
  });
});

describe("metadata re-sealing", () => {
  it("re-encrypts metadata under the same file key so content still decrypts", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("rename me"), {
      name: "draft.txt",
      type: "text/plain",
    });
    const opened = await openEnvelope(vaultKey, encrypted.envelope);
    expect(opened.metadata.name).toBe("draft.txt");

    const renamed = await sealFileMetadata(opened.fileKey, {
      name: "final.txt",
      type: "text/plain",
      size: 9,
    });
    expect(renamed.metadata_iv).not.toBe(encrypted.envelope.metadata_iv);
    const updated: FileEnvelope = { ...encrypted.envelope, ...renamed };
    const reopened = await openEnvelope(vaultKey, updated);
    expect(reopened.metadata).toEqual({ name: "final.txt", type: "text/plain", size: 9 });

    const decrypted = await decryptFile(vaultKey, updated, encrypted.ciphertext);
    expect(decoder.decode(decrypted.data)).toBe("rename me");
    expect(decrypted.metadata.name).toBe("final.txt");
  });

  it("rejects a renamed metadata ciphertext with a mismatched IV", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("x"), {
      name: "one.txt",
      type: "text/plain",
    });
    const opened = await openEnvelope(vaultKey, encrypted.envelope);
    const sealed = await sealFileMetadata(opened.fileKey, {
      name: "two.txt",
      type: "text/plain",
      size: 1,
    });
    await expect(
      openEnvelope(vaultKey, { ...encrypted.envelope, metadata_ct: sealed.metadata_ct }),
    ).rejects.toBeInstanceOf(VaultCryptoError);
  });
});

describe("envelope validation and transport header", () => {
  it("encodes and decodes the X-Vault-Envelope header", async () => {
    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("header test"), {
      name: "h.txt",
      type: "text/plain",
    });
    const header = encodeEnvelopeHeader(encrypted.envelope);
    expect(header).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeEnvelopeHeader(header)).toEqual(encrypted.envelope);
    // JSON keys are emitted in canonical sorted order.
    const raw = JSON.parse(decoder.decode(fromBase64Url(header))) as Record<string, unknown>;
    expect(Object.keys(raw)).toEqual([
      "alg",
      "content_iv",
      "key_iv",
      "key_wrap",
      "metadata_ct",
      "metadata_iv",
      "v",
    ]);
  });

  it("rejects missing, malformed or wrong-version envelopes", async () => {
    expect(() => decodeEnvelopeHeader(null)).toThrow(VaultCryptoError);
    expect(() => decodeEnvelopeHeader("")).toThrow(VaultCryptoError);
    expect(() => decodeEnvelopeHeader("!!!")).toThrow(VaultCryptoError);
    expect(() => parseFileEnvelope(null)).toThrow(VaultCryptoError);
    expect(() => parseFileEnvelope({ v: 2, alg: "AES-256-GCM" })).toThrow(VaultCryptoError);
    expect(() => parseFileEnvelope({ v: 1, alg: "AES-128-GCM" })).toThrow(VaultCryptoError);

    const { vaultKey } = await makeVault();
    const encrypted = await encryptFile(vaultKey, encoder.encode("shape"), {
      name: "s.txt",
      type: "text/plain",
    });
    expect(() =>
      parseFileEnvelope({ ...encrypted.envelope, key_wrap: toBase64(new Uint8Array(47)) }),
    ).toThrow(VaultCryptoError);
    expect(() =>
      parseFileEnvelope({ ...encrypted.envelope, metadata_ct: toBase64(new Uint8Array(16)) }),
    ).toThrow(VaultCryptoError);
    expect(() =>
      parseFileEnvelope({
        ...encrypted.envelope,
        metadata_ct: toBase64(new Uint8Array(2305)),
      }),
    ).toThrow(VaultCryptoError);
    expect(() => parseFileEnvelope({ ...encrypted.envelope, extra: true })).not.toThrow();
    expect(parseFileEnvelope(encrypted.envelope)).toEqual(encrypted.envelope);
  });

  it("honours a server-provided iteration count above the default", async () => {
    const created = await createVault("slow but steady passphrase", 600_000);
    const serverView = { ...created.envelope };
    const unlocked = await unlockVault("slow but steady passphrase", serverView);
    const encrypted = await encryptFile(unlocked, encoder.encode("re-derived"), {
      name: "r.txt",
      type: "text/plain",
    });
    const decrypted = await decryptFile(created.vaultKey, encrypted.envelope, encrypted.ciphertext);
    expect(decoder.decode(decrypted.data)).toBe("re-derived");
  });
});
