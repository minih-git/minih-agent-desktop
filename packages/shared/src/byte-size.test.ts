/**
 * What a byte count reads as.
 *
 * One function replaced seven copies that disagreed about two things: whether a
 * count of zero has a reading at all, and whether a value past a gigabyte rolls
 * into GB or keeps counting in MB. The second was a bug: a 2 GiB install read
 * "2048.00 MB" on every surface that had no GB branch.
 */
import { describe, expect, it } from "vitest";

import { formatByteSize } from "./byte-size.js";

it("a byte count steps up through the binary units", () => {
  expect(formatByteSize(1)).toBe("1 B");
  expect(formatByteSize(512)).toBe("512 B");
  expect(formatByteSize(1024)).toBe("1.0 KB");
  expect(formatByteSize(1536)).toBe("1.5 KB");
  expect(formatByteSize(1024 * 1024)).toBe("1.00 MB");
  expect(formatByteSize(3 * 1024 * 1024)).toBe("3.00 MB");
});

it("a gigabyte and beyond reads in GB instead of counting megabytes", () => {
  // The bug: a surface with no GB branch printed "1024.00 MB" here.
  expect(formatByteSize(1024 ** 3)).toBe("1.00 GB");
  expect(formatByteSize(2 * 1024 ** 3)).toBe("2.00 GB");
  expect(formatByteSize(1536 * 1024 ** 2)).toBe("1.50 GB");
  // And it keeps going rather than rolling into an unlabelled number.
  expect(formatByteSize(1024 ** 4)).toBe("1.00 TB");
});

it("the precision of each unit is part of the reading", () => {
  // Bytes are whole, KB carries one decimal, MB and above carry two: a size the
  // user compares against a disk figure must not lose the second digit.
  expect(formatByteSize(1023)).toBe("1023 B");
  expect(formatByteSize(1024 * 1024 - 1)).toBe("1024.0 KB");
  expect(formatByteSize(1024 ** 3 - 1)).toBe("1024.00 MB");
});

it("a count that is not a usable number has no reading", () => {
  // An unknown size is not zero: catalog and file surfaces show a dash so the
  // user does not read "0 B" as "the file is empty".
  expect(formatByteSize(undefined)).toBe("—");
  expect(formatByteSize(null)).toBe("—");
  expect(formatByteSize(Number.NaN)).toBe("—");
  expect(formatByteSize(Number.POSITIVE_INFINITY)).toBe("—");
  expect(formatByteSize(-1)).toBe("—");
});

it("a caller may ask for zero to read as zero instead of a dash", () => {
  // A sync progress report always knows its count, so "0 B" is the honest
  // reading there; a file catalog does not, so it keeps the dash.
  expect(formatByteSize(0, { zero: "zero" })).toBe("0 B");
  expect(formatByteSize(undefined, { zero: "zero" })).toBe("0 B");
  expect(formatByteSize(Number.NaN, { zero: "zero" })).toBe("0 B");
  expect(formatByteSize(-1, { zero: "zero" })).toBe("0 B");
});

it("a caller may ask for a locale and a one-decimal ceiling", () => {
  // The storage card formats each unit with the user's language, and it keeps a
  // single decimal above a megabyte.
  const german = formatByteSize(1536 * 1024 * 1024, { locale: "de-DE", maximumFractionDigits: 1 });
  expect(german).toBe("1,5 GB");
  const plain = formatByteSize(1536 * 1024 * 1024, { maximumFractionDigits: 1 });
  expect(plain).toBe("1.5 GB");
});

it("the unit names are the ones each surface already showed", () => {
  // Nothing renamed a unit: the surfaces that said KB and MB still say KB and MB.
  expect(formatByteSize(2048).endsWith(" KB")).toBe(true);
  expect(formatByteSize(2 * 1024 * 1024).endsWith(" MB")).toBe(true);
  expect(formatByteSize(2 * 1024 ** 3).endsWith(" GB")).toBe(true);
});

it("one storage card prints IEC unit names", () => {
  // The disk figures a person compares against a utility that says KiB.
  expect(formatByteSize(1536, { units: "iec", maximumFractionDigits: 1 })).toBe("1.5 KiB");
  expect(formatByteSize(2 * 1024 ** 3, { units: "iec" })).toBe("2.00 GiB");
});

it("a fractional byte is rounded to a whole one", () => {
  expect(formatByteSize(512.4)).toBe("512 B");
  expect(formatByteSize(512.6)).toBe("513 B");
});
