import { describe, expect, it } from "vitest";

import {
  activityLabel,
  classifyFile,
  describeUserAgent,
  filenameFromDisposition,
  formatBytes,
  initials,
  percent,
} from "@/lib/format";
import {
  accountPasswordChecks,
  passphraseStrength,
  validateAccountPassword,
  validateEmail,
} from "@/lib/validation";

describe("format helpers", () => {
  it("formats byte sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("derives initials and percentages safely", () => {
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("  cher ")).toBe("C");
    expect(initials("")).toBe("?");
    expect(percent(50, 200)).toBe(25);
    expect(percent(1, 0)).toBe(0);
    expect(percent(400, 200)).toBe(100);
  });

  it("classifies files by MIME type and extension", () => {
    expect(classifyFile("photo.png", "image/png")).toEqual({ category: "image", label: "Image" });
    expect(classifyFile("scan.bin", "application/pdf")).toEqual({ category: "pdf", label: "PDF" });
    expect(classifyFile("sheet.txt", "text/csv")).toEqual({ category: "sheet", label: "Spreadsheet" });
    expect(classifyFile("readme.md", "text/markdown")).toEqual({ category: "text", label: "Text" });
    expect(classifyFile("archive.dat", "application/zip")).toEqual({ category: "archive", label: "Archive" });
    expect(classifyFile("mystery.dat", "application/x-unknown")).toEqual({ category: "file", label: "File" });
  });

  it("produces readable activity labels and falls back gracefully", () => {
    expect(activityLabel("file.uploaded")).toBe("Encrypted file uploaded");
    expect(activityLabel("vault.key_rotated")).toBe("Vault passphrase changed");
    expect(activityLabel("something.new_happened")).toBe("Something New happened");
  });

  it("parses Content-Disposition filenames", () => {
    expect(filenameFromDisposition("attachment; filename=\"report.pdf\"")).toBe("report.pdf");
    expect(filenameFromDisposition("attachment; filename*=UTF-8''caf%C3%A9%20menu.pdf")).toBe("café menu.pdf");
    expect(filenameFromDisposition("inline")).toBeNull();
    expect(filenameFromDisposition(null)).toBeNull();
  });

  it("describes user agents", () => {
    expect(describeUserAgent("Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36")).toBe(
      "Chrome on Windows",
    );
    expect(describeUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Version/17.0 Safari/605.1")).toBe(
      "Safari on macOS",
    );
    expect(describeUserAgent(null)).toBe("Unknown browser");
  });
});

describe("validation helpers", () => {
  it("mirrors the account password policy", () => {
    expect(validateAccountPassword("short")).toMatch(/at least 12/);
    expect(validateAccountPassword("password1234")).toMatch(/common-password/);
    expect(validateAccountPassword("alllowercase")).toMatch(/Mix upper and lower/);
    expect(validateAccountPassword("alllowercaselettersandmore")).toBeNull();
    expect(validateAccountPassword("Correct-Horse-9")).toBeNull();
    expect(accountPasswordChecks("Correct-Horse-9").every((check) => check.met)).toBe(true);
  });

  it("validates email shape loosely", () => {
    expect(validateEmail("")).toBeTruthy();
    expect(validateEmail("not-an-email")).toBeTruthy();
    expect(validateEmail("ada@example.com")).toBeNull();
  });

  it("rates passphrase strength", () => {
    expect(passphraseStrength("").score).toBe(0);
    expect(passphraseStrength("abc").score).toBe(1);
    expect(passphraseStrength("correct horse battery staple").score).toBeGreaterThanOrEqual(3);
    expect(passphraseStrength("aaaaaaaaaaaaaaaaaaaa").score).toBe(1);
  });
});
