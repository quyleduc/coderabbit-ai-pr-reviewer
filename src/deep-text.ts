const MAX_ROWS = 50
const MAX_ROW_CHARS = 200

/**
 * The bot trusts HTML-comment markers in its own comments as review state, so
 * no text from a PR or a model may contribute one, not even inside backticks.
 */
export function plainText(value: string): string {
  return value.replace(/</g, '&lt;').replace(/-->/g, '--&gt;')
}

/** Bounded so that huge PRs stay under GitHub's comment size limit. */
export function listSection(
  title: string,
  rows: readonly string[],
  maxChars = MAX_ROW_CHARS,
  maxRows = MAX_ROWS
): string {
  if (rows.length === 0) return ''
  const shown = rows
    .slice(0, maxRows)
    .map(row => plainText(row.replace(/[\r\n`]/g, ' ')).slice(0, maxChars))
  if (rows.length > maxRows) shown.push(`and ${rows.length - maxRows} more`)
  return `\n<details>\n<summary>${title} (${
    rows.length
  })</summary>\n\n* ${shown.join('\n* ')}\n\n</details>`
}

/** Shows fewer rows per list until the whole text fits in one comment. */
export function fitSections(
  // eslint-disable-next-line no-unused-vars
  render: (maxRows: number) => string,
  maxChars = 40000
): string {
  let text = ''
  for (const maxRows of [MAX_ROWS, 25, 10, 3]) {
    text = render(maxRows)
    if (text.length <= maxChars) break
  }
  return text
}
