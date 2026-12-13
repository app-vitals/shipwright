/**
 * lib/csv.ts
 * Minimal CSV writer for export routes: RFC 4180 quoting, spreadsheet-formula
 * neutralisation, and a streaming body whose end is explicit.
 *
 * - Text cells containing a comma, double quote, CR or LF are quoted, with
 *   embedded quotes doubled.
 * - Text cells that start with `=`, `+`, `-` or `@` (or a tab / CR, which some
 *   spreadsheets also treat as formula starters) get a leading `'` so Excel and
 *   Sheets show them as text instead of evaluating them.
 * - Numeric cells (typeof number) are never neutralised, so a negative number
 *   stays `-3`. Numeric-looking *strings* are text and are neutralised.
 * - A stream that finishes writes a final `# end,<rows>` row. If the source
 *   throws after bytes were sent the body errors without that row, so a
 *   truncated file is distinguishable from a complete one.
 */

export type CsvCell = string | number | boolean | null | undefined;

const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

/** Marker prefix of the final row of a complete streamed export. */
export const CSV_END_MARKER = "# end";

export function escapeCsvCell(cell: CsvCell): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "number") return Number.isFinite(cell) ? String(cell) : "";
  if (typeof cell === "boolean") return cell ? "true" : "false";
  const text = FORMULA_START.test(cell) ? `'${cell}` : cell;
  return NEEDS_QUOTES.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** One CSV record, CRLF-terminated. */
export function csvRow(cells: readonly CsvCell[]): string {
  return `${cells.map(escapeCsvCell).join(",")}\r\n`;
}

/**
 * Stream `header` then every row from `rows` as UTF-8 CSV. Rows are pulled one
 * at a time, so memory stays flat. Completion appends the end marker row; a
 * source error errors the stream (no marker).
 */
export function csvStream(
  header: readonly string[],
  rows: AsyncIterable<readonly CsvCell[]> | Iterable<readonly CsvCell[]>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator =
    Symbol.asyncIterator in rows
      ? (rows as AsyncIterable<readonly CsvCell[]>)[Symbol.asyncIterator]()
      : (rows as Iterable<readonly CsvCell[]>)[Symbol.iterator]();
  let count = 0;
  let headerSent = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(encoder.encode(csvRow(header)));
        return;
      }
      const next = await iterator.next();
      if (next.done) {
        controller.enqueue(
          encoder.encode(csvRow([CSV_END_MARKER, count])),
        );
        controller.close();
        return;
      }
      count++;
      controller.enqueue(encoder.encode(csvRow(next.value)));
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}
