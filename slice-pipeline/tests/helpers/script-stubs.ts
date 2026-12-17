// Stubs for the slice-pipeline's script tests: `bd` and `archon` replaced on
// PATH by scripts that log their argv and print what the test told them to.
// useStubs() registers the per-test temp directory; the rest read it.

import { afterEach, beforeEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export let bin: string;

// A stub that logs `<BEADS_DIR>\t<argv>` and prints the file named by
// <NAME>_OUT, exiting with <NAME>_EXIT. <NAME>_OUT_<subcommand> and
// <NAME>_EXIT_<subcommand> (bd list, bd show, ...) win over those, and the
// output and exit code byArgs() wrote for the exact argv win over both.
export function stub(name: string) {
  const path = join(bin, name);
  const upper = name.toUpperCase();
  writeFileSync(
    path,
    `#!/bin/bash
printf '%s\\t%s\\n' "\${BEADS_DIR:-}" "$*" >> "${bin}/${name}.log"
out="${upper}_OUT_\${1:-}"; out="\${!out:-\${${upper}_OUT:-}}"
exact="${bin}/${name}.by-args/$(printf '%s' "$*" | tr ' /' '__')"; [ -f "$exact" ] && out="$exact"
code="${upper}_EXIT_\${1:-}"; code="\${!code:-\${${upper}_EXIT:-0}}"
[ -f "$exact.exit" ] && code="$(cat "$exact.exit")"
[ -n "$out" ] && cat "$out"
exit "$code"
`,
  );
  chmodSync(path, 0o755);
}

export function output(name: string, text: string): string {
  const path = join(bin, `${name}.out`);
  writeFileSync(path, text);
  return path;
}

// Makes stub `name` print `text` when called with exactly `args`, and exit
// with `exit` when one is given.
export function byArgs(name: string, args: string, text: string, exit?: number) {
  mkdirSync(join(bin, `${name}.by-args`), { recursive: true });
  const path = join(bin, `${name}.by-args`, args.replace(/[ /]/g, "_"));
  writeFileSync(path, text);
  if (exit !== undefined) writeFileSync(`${path}.exit`, String(exit));
}

// Gives stub archon a record for `runId` in project `project`, which is how
// next and redispatch learn the project to start the next wave in.
export function runRecord(runId: string, project = "proj-1") {
  byArgs("archon", `workflow get ${runId} --json`, JSON.stringify({ id: runId, codebase_id: project }), 0);
}

// The argv of each `archon workflow run` the stub saw, without the record reads.
export function starts(): string[] {
  return calls("archon").map((line) => line.split("\t")[1]).filter((argv) => argv.startsWith("workflow run "));
}

export function calls(name: string): string[] {
  try {
    return readFileSync(join(bin, `${name}.log`), "utf8").trimEnd().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

export function run(cmd: string[], env: Record<string, string>) {
  const result = Bun.spawnSync(cmd, {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
    cwd: bin,
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    json: () => JSON.parse(result.stdout.toString()),
  };
}

// A fresh temp directory with stub `bd` and `archon` for every test.
export function useStubs(prefix: string) {
  beforeEach(() => {
    bin = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}.`)));
    stub("bd");
    stub("archon");
  });
  afterEach(() => rmSync(bin, { recursive: true, force: true }));
}
