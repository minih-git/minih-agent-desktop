/**
 * `text` inside a triple-backtick fence, on its own lines.
 *
 * A block a model is told to read as *data* has to arrive as data, and the
 * fenced form is the one every model already reads that way. The fence is
 * lengthened past the longest run of backticks inside the text, so a note that
 * itself contains a fence cannot end the block early and turn the rest of a
 * file into prose the model reads as its own instructions.
 *
 * This is the shared copy: `bot-home-preamble.ts` and the per-turn memory
 * notice both quote text this way, and two formats for "these are notes" would
 * be two things to keep in step.
 */
export function fenceQuotedText(text: string): string {
  const longest = longestBacktickRun(text);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** The longest run of consecutive backticks in `text`, or 0. */
function longestBacktickRun(text: string): number {
  let longest = 0;
  let current = 0;
  for (const character of text) {
    if (character === "`") {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}
