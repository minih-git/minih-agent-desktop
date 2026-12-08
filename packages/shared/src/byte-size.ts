/**
 * One byte count, one reading.
 *
 * [INPUT]: a number of bytes, and optionally how a caller wants a zero reading
 *   and a locale-aware number.
 * [OUTPUT]: `formatByteSize` and the `ByteSizeOptions` it accepts.
 * [POS]: the only byte-size formatter. Seven surfaces carried their own copy and
 *   they disagreed twice: whether zero has a reading, and whether a value past a
 *   gigabyte rolls into GB. The second was a bug — a surface with no GB branch
 *   printed "2048.00 MB" for a 2 GiB install, and a KB-only surface printed
 *   "2097152 KB". `byte-size.test.ts` pins the behaviour.
 *
 * The units are binary (1024) but their names stay KB/MB/GB, which is what every
 * surface already showed; renaming them to KiB would be a visible change nobody
 * asked for. The one surface that does say KiB formats with `locale` and its own
 * unit names, so it keeps calling this for the number only.
 */

/** How a caller wants the reading to differ from the default. */
export type ByteSizeOptions = {
  /**
   * What a count of zero, or a count that is not a usable number, reads as.
   *
   * `"dash"` (the default) suits a size the caller does not know: an unknown file
   * size must not read as "0 B", which means an empty file. `"zero"` suits a
   * running count that is always known, such as sync progress.
   */
  zero?: "dash" | "zero";
  /** A BCP 47 tag, for a surface that formats with the user's language. */
  locale?: string;
  /**
   * The most fraction digits a unit above bytes may show. The default is what each
   * unit already showed (one for KB, two above it).
   *
   * A ceiling, never a floor: bytes always read as whole numbers, and a
   * locale-formatted number drops the zeros it does not need, which is what every
   * surface showed before this formatter existed.
   */
  maximumFractionDigits?: number;
  /**
   * Which unit names to print. `"short"` (the default) is what every surface
   * already shows; `"iec"` prints KiB/MiB/GiB for the one storage card whose
   * figures the user compares against a disk utility that says KiB.
   */
  units?: "short" | "iec";
};

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;
const IEC_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/** Fraction digits each unit carries when the caller does not say otherwise. */
const DEFAULT_DIGITS = [0, 1, 2, 2, 2, 2] as const;

const DASH = "\u2014";

/**
 * The reading for one byte count.
 *
 * A value at or past a unit boundary steps up, so 1024 ** 3 reads "1.00 GB"
 * rather than "1024.00 MB". A count that is absent, not finite, or negative has no
 * reading unless the caller says a zero reading is honest.
 */
export function formatByteSize(bytes: number | null | undefined, options: ByteSizeOptions = {}): string {
  const usable = typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0;
  if (!usable) {
    return options.zero === "zero" ? "0 B" : DASH;
  }
  let index = 0;
  let scaled = bytes;
  while (scaled >= 1024 && index < UNITS.length - 1) {
    scaled /= 1024;
    index += 1;
  }
  // A whole byte has no fraction to show, whatever ceiling the caller set.
  const digits = index === 0 ? 0 : Math.max(0, options.maximumFractionDigits ?? DEFAULT_DIGITS[index]);
  const number =
    options.locale === undefined
      ? withDigits(scaled, digits)
      : new Intl.NumberFormat(options.locale, { maximumFractionDigits: digits }).format(scaled);
  const names = options.units === "iec" ? IEC_UNITS : UNITS;
  return `${number} ${names[index]}`;
}

function withDigits(value: number, digits: number): string {
  return digits === 0 ? String(Math.round(value)) : value.toFixed(digits);
}
