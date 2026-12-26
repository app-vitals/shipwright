import { describe, expect, it } from "bun:test";
import { detectSastInCi, RECOGNISED_SAST_TOOLS } from "./sast-detect";

const wf = (steps: string) => `name: scan
on: [push]
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
${steps}`;

describe("detectSastInCi", () => {
  it("passes when a recognised tool runs and a named SARIF artifact is uploaded", () => {
    const text = wf(`      - uses: actions/checkout@v4
      - run: semgrep scan --sarif --output semgrep.sarif
      - uses: actions/upload-artifact@v4
        with:
          name: sast-report
          path: semgrep.sarif
`);
    expect(detectSastInCi(text)).toBe(true);
  });

  it("passes for a CodeQL action with a named artifact (name-first step)", () => {
    const text = wf(`      - uses: github/codeql-action/analyze@v3
      - name: Upload
        uses: actions/upload-artifact@v4
        with:
          name: codeql-sarif
          path: results/*.sarif
`);
    expect(detectSastInCi(text)).toBe(true);
  });

  it("fails when a tool runs but no SARIF artifact is uploaded", () => {
    const text = wf(`      - uses: github/codeql-action/analyze@v3
`);
    expect(detectSastInCi(text)).toBe(false);
  });

  it("fails when the artifact upload is unnamed or not SARIF", () => {
    const unnamed = wf(`      - run: semgrep scan --sarif -o a.sarif
      - uses: actions/upload-artifact@v4
        with:
          path: a.sarif
`);
    const notSarif = wf(`      - run: semgrep scan
      - uses: actions/upload-artifact@v4
        with:
          name: logs
          path: build.log
`);
    expect(detectSastInCi(unnamed)).toBe(false);
    expect(detectSastInCi(notSarif)).toBe(false);
  });

  it("fails when there is no recognised tool", () => {
    const text = wf(`      - run: echo hi > r.sarif
      - uses: actions/upload-artifact@v4
        with:
          name: sast-report
          path: r.sarif
`);
    expect(detectSastInCi(text)).toBe(false);
  });

  it("fails for a Trivy job that only uploads SARIF via codeql-action/upload-sarif", () => {
    const text = wf(`      - run: trivy fs --format sarif -o trivy.sarif .
      - uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: trivy.sarif
      - uses: actions/upload-artifact@v4
        with:
          name: trivy-sarif
          path: trivy.sarif
`);
    expect(detectSastInCi(text)).toBe(false);
  });

  it("ignores tool names that appear only in comments", () => {
    const text = wf(`      # TODO: add semgrep
      - uses: actions/upload-artifact@v4
        with:
          name: x
          path: a.sarif
`);
    expect(detectSastInCi(text)).toBe(false);
  });

  it("fails when the tool and the SARIF artifact live in different workflow files", () => {
    const codeql = wf(`      - uses: github/codeql-action/analyze@v3
`);
    const trivy = wf(`      - run: trivy fs --format sarif -o trivy.sarif .
      - uses: actions/upload-artifact@v4
        with:
          name: trivy-sarif
          path: trivy.sarif
`);
    expect(detectSastInCi([codeql, trivy])).toBe(false);
    expect(detectSastInCi(`${codeql}\n---\n${trivy}`)).toBe(false);
  });

  it("passes when any one workflow file satisfies both checks", () => {
    const trivy = wf(`      - run: trivy fs --format sarif -o trivy.sarif .
`);
    const semgrep = wf(`      - run: semgrep scan --sarif --output semgrep.sarif
      - uses: actions/upload-artifact@v4
        with:
          name: sast-report
          path: semgrep.sarif
`);
    expect(detectSastInCi([trivy, semgrep])).toBe(true);
    expect(detectSastInCi(`${trivy}\n---\n${semgrep}`)).toBe(true);
  });

  it("ignores a tool named only in YAML keys (step name, artifact name)", () => {
    const text = wf(`      - name: Run semgrep
        run: trivy fs --format sarif -o r.sarif .
      - uses: actions/upload-artifact@v4
        with:
          name: semgrep-results
          path: r.sarif
`);
    expect(detectSastInCi(text)).toBe(false);
  });

  it("fails on empty text and exposes the tool list", () => {
    expect(detectSastInCi("")).toBe(false);
    expect(RECOGNISED_SAST_TOOLS).toContain("codeql");
    expect(RECOGNISED_SAST_TOOLS).toContain("semgrep");
  });
});
