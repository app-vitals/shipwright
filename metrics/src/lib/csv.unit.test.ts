/**
 * lib/csv.unit.test.ts
 * Unit: CSV escaping, formula neutralisation, and the streaming body's end marker.
 */

import { describe, expect, test } from "bun:test";
import { CSV_END_MARKER, csvRow, csvStream, escapeCsvCell } from "./csv.ts";

/** Tiny RFC 4180 parser, enough to round-trip what csvRow writes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  return rows;
}

describe("csv escaping", () => {
  test("a title with comma, quote and newline round-trips unchanged", () => {
    const title = 'Fix "parser", then\nretry\r\nagain';
    const [parsed] = parseCsv(csvRow(["T-1", title, 3]));
    expect(parsed).toEqual(["T-1", title, "3"]);
  });

  test.each(["=1+1", "+SUM(A1)", "-2+3", "@cmd"])(
    "neutralises text cell %p",
    (cell) => {
      expect(escapeCsvCell(cell)).toBe(`'${cell}`);
    },
  );

  test("numeric cells, including negatives, are untouched", () => {
    expect(escapeCsvCell(-3)).toBe("-3");
    expect(escapeCsvCell(-0.5)).toBe("-0.5");
    expect(escapeCsvCell(12)).toBe("12");
  });

  test("null, undefined and non-finite numbers are empty; booleans are words", () => {
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(undefined)).toBe("");
    expect(escapeCsvCell(Number.NaN)).toBe("");
    expect(escapeCsvCell(true)).toBe("true");
  });

  test("a neutralised cell that also needs quoting is quoted", () => {
    expect(escapeCsvCell("=a,b")).toBe(`"'=a,b"`);
  });
});

describe("csvStream", () => {
  test("writes header, rows, then an end marker with the row count", async () => {
    const text = await new Response(
      csvStream(
        ["id", "n"],
        [
          ["a", 1],
          ["b", -2],
        ],
      ),
    ).text();
    expect(parseCsv(text)).toEqual([
      ["id", "n"],
      ["a", "1"],
      ["b", "-2"],
      [CSV_END_MARKER, "2"],
    ]);
  });

  test("a source failure after first bytes errors the stream with no end marker", async () => {
    async function* rows() {
      yield ["a", 1];
      throw new Error("boom");
    }
    const reader = csvStream(["id", "n"], rows()).getReader();
    const chunks: string[] = [];
    let failure: unknown;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(new TextDecoder().decode(value));
      }
    } catch (err) {
      failure = err;
    }
    expect((failure as Error).message).toBe("boom");
    expect(chunks.join("")).not.toContain(CSV_END_MARKER);
    expect(chunks.length).toBeGreaterThan(0);
  });
});
