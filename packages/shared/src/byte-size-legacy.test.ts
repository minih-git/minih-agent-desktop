/**
 * Every surface's old reading, replayed against the one formatter.
 *
 * Batch 8 replaced seven copies and claimed only the gigabyte step-up changed.
 * That claim was wrong: forcing a minimum fraction count turned `500 B` into
 * `500.0 B` and `1 KiB` into `1.0 KiB` on three surfaces. This file pins the
 * old wording for every value below a gigabyte, and pins the step-up that is
 * the real fix, so the claim can be checked instead of asserted.
 */
import { describe, expect, it } from "vitest";

import { formatByteSize } from "./byte-size.js";

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/** The values every surface is sampled at. */
const SAMPLE = [0, 1, 500, 1023, KIB, 1536, 10 * KIB, MIB, 1.5 * MIB, 5 * MIB];

describe("the plugin catalog", () => {
  // `features/plugins/model.ts` @ github/main: a dash for an unknown size, whole
  // bytes, one decimal in KB, two in MB, and no GB branch.
  const legacy = (size?: number): string => {
    if (!size || size <= 0) return "\u2014";
    if (size < KIB) return `${size} B`;
    if (size < MIB) return `${(size / KIB).toFixed(1)} KB`;
    return `${(size / MIB).toFixed(2)} MB`;
  };

  it("reads exactly as it did below a gigabyte", () => {
    for (const bytes of [undefined, ...SAMPLE]) {
      expect(formatByteSize(bytes), `${bytes}`).toBe(legacy(bytes));
    }
  });

  it("steps up to GB where it used to keep counting megabytes", () => {
    // The documented change, and the only one on this surface.
    expect(legacy(GIB)).toBe("1024.00 MB");
    expect(formatByteSize(GIB)).toBe("1.00 GB");
    expect(formatByteSize(3 * GIB)).toBe("3.00 GB");
  });
});

describe("the file viewer and the tool chips", () => {
  // `components/workpanel/FilesTab.tsx` and `lib/tool-presentation.ts` @
  // github/main are the same function: a known size, whole bytes, one decimal
  // above them, no GB branch.
  const legacy = (size: number): string => {
    if (size < KIB) return `${size} B`;
    if (size < MIB) return `${(size / KIB).toFixed(1)} KB`;
    return `${(size / MIB).toFixed(1)} MB`;
  };
  const now = (size: number) => formatByteSize(size, { zero: "zero", maximumFractionDigits: 1 });

  it("reads exactly as it did, including the empty file it always knew the size of", () => {
    for (const bytes of SAMPLE) {
      expect(now(bytes), `${bytes}`).toBe(legacy(bytes));
    }
    // The regression this test exists for: an empty file is a size of zero, not
    // an unknown size.
    expect(legacy(0)).toBe("0 B");
    expect(now(0)).toBe("0 B");
  });

  it("steps up to GB where it used to keep counting megabytes", () => {
    expect(legacy(GIB)).toBe("1024.0 MB");
    expect(now(GIB)).toBe("1.0 GB");
    expect(now(3 * GIB)).toBe("3.0 GB");
  });
});

describe("the storage card", () => {
  // `features/settings/StorageSettingsSection.tsx` @ github/main: IEC unit names,
  // the user's language, `maximumFractionDigits: 1` and no minimum.
  const legacy = (bytes: number, language: string): string => {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    const size = Math.max(0, bytes);
    const index = size > 0 ? Math.min(4, Math.floor(Math.log(size) / Math.log(1024))) : 0;
    return `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(
      size / 1024 ** index,
    )} ${units[index]}`;
  };
  const now = (bytes: number, language: string) =>
    formatByteSize(bytes, {
      units: "iec",
      locale: language,
      zero: "zero",
      maximumFractionDigits: 1,
    });

  it("reads exactly as it did in both languages", () => {
    for (const language of ["en", "de-DE", "zh-CN"]) {
      for (const bytes of SAMPLE) {
        expect(now(bytes, language), `${language} ${bytes}`).toBe(legacy(bytes, language));
      }
    }
  });

  it("keeps a trailing zero off a whole unit, which the old card also did", () => {
    // A forced minimum digit turned these into "1.0 KiB" and "1.0 GiB".
    expect(legacy(KIB, "en")).toBe("1 KiB");
    expect(now(KIB, "en")).toBe("1 KiB");
    expect(legacy(10 * KIB, "en")).toBe("10 KiB");
    expect(now(10 * KIB, "en")).toBe("10 KiB");
    expect(legacy(GIB, "en")).toBe("1 GiB");
    expect(now(GIB, "en")).toBe("1 GiB");
    expect(legacy(500, "en")).toBe("500 B");
    expect(now(500, "en")).toBe("500 B");
  });
});

describe("the remote composer's attachment chip", () => {
  // `apps/remote-web/src/components/chat/ChatComposer.tsx` @ github/main: whole
  // bytes below a kibibyte, whole KB above it, and never MB.
  const legacy = (bytes: number): string =>
    bytes >= KIB ? `${Math.round(bytes / KIB)} KB` : `${bytes} B`;
  const now = (bytes: number) =>
    formatByteSize(bytes, { zero: "zero", maximumFractionDigits: 0 });

  it("reads exactly as it did below a kibibyte", () => {
    for (const bytes of [0, 1, 500, 1023]) {
      expect(now(bytes), `${bytes}`).toBe(legacy(bytes));
    }
  });

  it("steps up where it used to keep counting kilobytes", () => {
    // 1536 B used to read "2 KB" because the chip rounded; it now says "1.5 KB",
    // and a megabyte that used to read "1024 KB" now says "1 MB".
    expect(legacy(1536)).toBe("2 KB");
    expect(now(1536)).toBe("2 KB");
    expect(legacy(MIB)).toBe("1024 KB");
    expect(now(MIB)).toBe("1 MB");
    expect(now(1.5 * MIB)).toBe("2 MB");
    expect(legacy(1024 * KIB)).toBe("1024 KB");
    expect(now(GIB)).toBe("1 GB");
  });
});

describe("the sync progress report", () => {
  // `features/settings/config-sync-progress.ts` @ github/main: whole bytes,
  // one decimal in KB, two in MB and GB. This surface already had every branch.
  const legacy = (bytes: number): string => {
    const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (value < KIB) return `${Math.round(value)} B`;
    if (value < MIB) return `${(value / KIB).toFixed(1)} KB`;
    if (value < GIB) return `${(value / MIB).toFixed(2)} MB`;
    return `${(value / GIB).toFixed(2)} GB`;
  };

  it("reads exactly as it did, at every unit", () => {
    for (const bytes of [0, ...SAMPLE, GIB, 3 * GIB, 1.5 * GIB]) {
      expect(formatByteSize(bytes, { zero: "zero" }), `${bytes}`).toBe(legacy(bytes));
    }
  });
});
