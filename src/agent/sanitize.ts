/**
 * Strip lone UTF-16 surrogate code points that cannot be encoded as UTF-8.
 *
 * Streamed model output occasionally contains unpaired surrogate code points
 * (a high surrogate U+D800–U+DBFF without a trailing low surrogate, or a low
 * surrogate U+DC00–U+DFFF on its own). Left in place they throw when downstream
 * consumers re-encode the string as UTF-8 — the Telegram API and the
 * post-processing transcript writers both do. Valid surrogate pairs (which
 * encode astral characters like emoji) are matched first and kept intact, so
 * only the unpaired halves are removed; all other code points pass through.
 */
export const sanitizeText = (text: string): string =>
  text.replace(
    /[\uD800-\uDBFF][\uDC00-\uDFFF]|([\uD800-\uDFFF])/g,
    (match, lone: string | undefined) => (lone == null ? match : ""),
  );

/**
 * The first `maxChars` code units of `text`, never ending in a high surrogate: a cut that would
 * split a surrogate pair in two moves past the whole character, and a high surrogate the text
 * carries on its own is left out too, cut or no cut, so the head never ends in half a character.
 */
export const cutHead = (text: string, maxChars: number): string =>
  text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, "");

/**
 * The last `maxChars` code units of `text`, never starting with a low surrogate: the rule
 * `cutHead` follows, at the other end.
 */
export const cutTail = (text: string, maxChars: number): string =>
  text.slice(Math.max(0, text.length - maxChars)).replace(/^[\uDC00-\uDFFF]/u, "");
