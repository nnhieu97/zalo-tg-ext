import { html } from '@mtcute/node';
import type { InputText } from '@mtcute/core';

/**
 * mtcute's `html()` follows HTML whitespace rules and collapses plain `\n`
 * outside `<pre>` blocks into spaces. Convert newlines to `<br>` outside `<pre>`
 * so multi-line messages and captions keep Bot-API-compatible line breaks.
 */
export function toMtcuteHtml(text: string): InputText {
  const normalized = text
    .split(/(<pre(?:\s[^>]*)?>[\s\S]*?<\/pre>)/gi)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\r?\n/g, '<br>')))
    .join('');
  return html(normalized);
}
