// Text from strangers on the way to a terminal. A protocol, a result manifest,
// a flag note or a contract's VERSION can carry escape sequences that move the
// cursor, erase lines, hide text or set the window title, and characters that
// turn the direction of the text around them: printed as they are, they could
// hide or rewrite what the person at the terminal is judging.

/**
 * Control characters (C0, DEL and C1, whose U+009B starts an escape sequence
 * on some terminals), characters that change the direction of text, and
 * invisible ones.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
/** The same, less the C0 characters JSON.stringify writes as escapes already. */
const UNSAFE_IN_JSON = /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

const code = (char: string) => char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

/** Text as a terminal should show it: line breaks kept, every other such character shown as its code. */
export const visible = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.replace(UNSAFE, (char) => `<U+${code(char)}>`))
    .join('\n');

/**
 * A value that should be one line, such as a contract's VERSION or a token's
 * symbol, as a terminal should show it: line breaks shown as their codes too,
 * so that it cannot start a line of its own.
 */
export const visibleLine = (text: string): string => text.replace(UNSAFE, (char) => `<U+${code(char)}>`);

/** A value as JSON for a terminal: still valid JSON, with such characters written as \u escapes. */
export const terminalJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(UNSAFE_IN_JSON, (char) => `\\u${code(char).toLowerCase()}`);
