import { html } from '@mtcute/node';
import type { InputText, TextWithEntities } from '@mtcute/core';

/**
 * mtcute's `html()` follows HTML whitespace rules and collapses plain `\n`
 * outside `<pre>` blocks into spaces. Convert newlines to `<br>` outside `<pre>`
 * so multi-line messages and captions keep Bot-API-compatible line breaks.
 * Also drop zero-length/out-of-bounds entities (e.g. from `<b></b>` or
 * whitespace-only tags) so MTProto never rejects with `ENTITY_BOUNDS_INVALID`.
 */
export function toMtcuteHtml(text: string): InputText {
  const normalized = text
    .split(/(<pre(?:\s[^>]*)?>[\s\S]*?<\/pre>)/gi)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\r?\n/g, '<br>')))
    .join('');
  const parsed = html(normalized) as TextWithEntities;
  if (!parsed || typeof parsed === 'string' || !parsed.entities?.length) {
    return parsed;
  }
  const textLen = parsed.text.length;
  const entities = parsed.entities.filter(
    (e) => e.length > 0 && e.offset >= 0 && e.offset + e.length <= textLen,
  );
  return entities.length > 0 ? { text: parsed.text, entities } : parsed.text;
}
