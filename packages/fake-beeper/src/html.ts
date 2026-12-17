/**
 * Beeper Desktop holds a message's text as an HTML fragment and hands it back that way: text sent
 * as `a & b` reads `a &amp; b` ever after. A client that shows it as it comes shows the codes.
 */
export function asHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
