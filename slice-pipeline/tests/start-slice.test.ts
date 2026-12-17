// Drives start-slice's and plan-epic's scripts as the engine runs them, with
// `bd` and `archon` replaced by stubs on PATH, and holds both workflows'
// YAML to what the scripts read and print.

import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bin, byArgs, calls, output, run, runRecord, starts, useStubs } from "./helpers/script-stubs.ts";

const ROOT = resolve(import.meta.dir, "..");
const CHECK = join(ROOT, "workflows/start-slice/scripts/check.ts");
const LAND = join(ROOT, "workflows/start-slice/scripts/land.ts");
const APPLY_SEAMS = join(ROOT, "workflows/start-slice/scripts/apply-seams.ts");
const PLAN = join(ROOT, "workflows/plan-epic/scripts/plan.ts");

useStubs("start-slice-test");

// bd's two shapes: `bd show` names each dependency with its status and
// dependency_type, `bd list` with depends_on_id and type.
type Dep = [id: string, status: string];
const shown = (id: string, status: string, deps: Dep[] = [], extra: Record<string, unknown> = {}) => [
  {
    id,
    status,
    parent: "p",
    dependencies: [
      ...deps.map(([dep, depStatus]) => ({ id: dep, status: depStatus, dependency_type: "blocks" })),
      { id: "p", status: "open", dependency_type: "parent-child" },
    ],
    ...extra,
  },
];
const listed = (id: string, status: string, blockers: string[] = [], extra: Record<string, unknown> = {}) => ({
  id,
  status,
  parent: "p",
  dependencies: [
    ...blockers.map((blocker) => ({ issue_id: id, depends_on_id: blocker, type: "blocks" })),
    { issue_id: id, depends_on_id: "p", type: "parent-child" },
  ],
  ...extra,
});

function show(id: string, rows: unknown) {
  byArgs("bd", `show ${id} --json`, JSON.stringify(rows));
}
function list(id: string, rows: unknown[], all = false) {
  byArgs("bd", `list --parent ${id}${all ? " --all" : ""} --json --limit 0`, JSON.stringify(rows));
}

describe("check", () => {
  const inputs = { INPUTS_BEAD: "p.2", INPUTS_BEADS_DIR: "/tracker/.beads" };

  test("ready when every blocker is closed, with the claimed and free siblings as in flight", () => {
    show("p.2", shown("p.2", "open", [["p.1", "closed"]]));
    list("p.2", []);
    list("p", [
      listed("p.1", "closed"),
      listed("p.2", "open", ["p.1"]),
      listed("p.3", "in_progress", [], { assignee: "archon" }),
      listed("p.4", "open", ["p.1"]),
      listed("p.5", "open", ["p.2"]),
      listed("p.6", "open", ["outside.1"]),
    ], true);
    const r = run(["bun", CHECK], inputs);
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({
      bead: "p.2",
      parent: "p",
      verdict: "ready",
      reason: "every blocker of p.2 is closed",
      candidates: ["p.2"],
      in_flight: ["p.3", "p.4"],
    });
    expect(calls("bd").every((line) => line.startsWith("/tracker/.beads\t"))).toBe(true);
  });

  test("waiting names the blockers still open, and asks for no proposal", () => {
    show("p.3", shown("p.3", "open", [["p.1", "closed"], ["p.2", "in_progress"]]));
    list("p.3", []);
    const r = run(["bun", CHECK], { ...inputs, INPUTS_BEAD: "p.3" });
    expect(r.json()).toMatchObject({ verdict: "waiting", reason: "p.3 waits on p.2", candidates: [], in_flight: [] });
  });

  test("a bead already closed ends as closed, so a second start of a merged bead does nothing", () => {
    show("p.2", shown("p.2", "closed"));
    const r = run(["bun", CHECK], inputs);
    expect(r.json()).toMatchObject({ verdict: "closed", candidates: [] });
  });

  test("a claimed bead is skipped, so a second start never builds it twice", () => {
    show("p.2", shown("p.2", "in_progress", [], { assignee: "archon" }));
    const r = run(["bun", CHECK], inputs);
    expect(r.json()).toMatchObject({ verdict: "skipped", reason: "p.2 is in_progress, claimed by archon, so another run is on it" });
  });

  test("an open bead with an assignee is skipped too", () => {
    show("p.2", shown("p.2", "open", [], { assignee: "sam" }));
    expect(run(["bun", CHECK], inputs).json()).toMatchObject({ verdict: "skipped" });
  });

  // bd refuses to close a bead with an open child, so its slice would merge
  // and then fail its close.
  test("a bead with open children of its own is skipped", () => {
    show("p.2", shown("p.2", "open"));
    list("p.2", [{ id: "p.2.1", parent: "p.2", status: "open" }]);
    expect(run(["bun", CHECK], inputs).json()).toMatchObject({ verdict: "skipped", candidates: [] });
  });

  test("fails the node when bd fails, rather than skipping a bead it could not read", () => {
    const r = run(["bun", CHECK], { ...inputs, BD_EXIT: "3" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("bd show p.2 --json exited 3");
  });

  test.each([["bead", { INPUTS_BEAD: "" }], ["beads_dir", { INPUTS_BEADS_DIR: "" }]])("refuses an empty %s", (name, extra) => {
    const r = run(["bun", CHECK], { ...inputs, ...extra });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${name} is empty`);
    expect(calls("bd")).toEqual([]);
  });
});

describe("land", () => {
  const inputs = (extra: Record<string, string> = {}) => ({
    INPUTS_BEAD: "p.1",
    INPUTS_BEADS_DIR: "/tracker/.beads",
    INPUTS_VERDICT: "ready",
    INPUTS_WAVE: '["p.1"]',
    WORKFLOW_ID: "run-9",
    ...extra,
  });

  test.each(["waiting", "closed", "skipped"])("a %s check ran no slice and ends with that outcome", (verdict) => {
    show("p.1", shown("p.1", "open"));
    const r = run(["bun", LAND], inputs({ INPUTS_VERDICT: verdict, INPUTS_WAVE: "[]" }));
    expect(r.json()).toMatchObject({ outcome: verdict, unblocked: [], closed_parent: false });
  });

  test("held when the seam gate kept the bead out of the wave", () => {
    show("p.1", shown("p.1", "open"));
    const r = run(["bun", LAND], inputs({ INPUTS_WAVE: "[]" }));
    expect(r.json()).toMatchObject({ outcome: "held", reason: "the seam gate held p.1 back" });
  });

  test("held, and out of its epic, when the seam gate took it out", () => {
    show("p.1", [{ id: "p.1", status: "open", dependencies: [] }]);
    const r = run(["bun", LAND], inputs({ INPUTS_WAVE: "[]" }));
    expect(r.json()).toMatchObject({ outcome: "held", parent: "", reason: "the seam gate held p.1 back and took it out of its epic" });
  });

  test("not_merged when the bead is still open after its slice, and nothing is freed", () => {
    show("p.1", shown("p.1", "in_progress", [], { assignee: "archon" }));
    const r = run(["bun", LAND], inputs());
    expect(r.json()).toMatchObject({ outcome: "not_merged", unblocked: [] });
    expect(calls("bd")).toEqual(["/tracker/.beads\tshow p.1 --json"]);
  });

  test("merged frees exactly the open, unclaimed dependents whose every blocker is closed", () => {
    show("p.1", shown("p.1", "closed"));
    list("p", [
      listed("p.1", "closed"),
      listed("p.2", "closed"),
      listed("p.3", "open", ["p.1", "p.2"]), // freed
      listed("p.4", "open", ["p.1", "p.5"]), // p.5 still open
      listed("p.5", "in_progress", [], { assignee: "archon" }),
      listed("p.6", "open", ["p.2"]), // waits on another bead only
      listed("p.7", "open", ["p.1", "out.1"]), // its outside blocker is closed
      listed("p.8", "open", ["p.1", "out.2"]), // its outside blocker is open
      listed("p.9", "open", ["p.1"]), // has an open child of its own
      listed("p.10", "open", ["p.1"], { assignee: "sam" }), // claimed by hand
    ], true);
    show("out.1", [{ id: "out.1", status: "closed" }]);
    show("out.2", [{ id: "out.2", status: "open" }]);
    for (const id of ["p.3", "p.7"]) list(id, []);
    list("p.9", [{ id: "p.9.1", parent: "p.9", status: "open" }]);
    const r = run(["bun", LAND], inputs());
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({
      outcome: "merged",
      bead: "p.1",
      parent: "p",
      unblocked: ["p.3", "p.7"],
      closed_parent: false,
      reason: "p.1 merged, which frees p.3, p.7",
    });
    expect(calls("bd").filter((line) => line.includes("close"))).toEqual([]);
  });

  test("the epic's last merge closes the epic", () => {
    show("p.1", shown("p.1", "closed"));
    show("p", [{ id: "p", status: "open" }]);
    list("p", [listed("p.1", "closed"), listed("p.2", "closed", ["p.1"])], true);
    const r = run(["bun", LAND], inputs());
    expect(r.json()).toMatchObject({ outcome: "merged", unblocked: [], closed_parent: true });
    expect(calls("bd")).toContain("/tracker/.beads\tclose p --reason every child closed; closed by start-slice run run-9");
  });

  test("an epic a sibling already closed is not closed again", () => {
    show("p.1", shown("p.1", "closed"));
    show("p", [{ id: "p", status: "closed" }]);
    list("p", [listed("p.1", "closed")], true);
    const r = run(["bun", LAND], inputs());
    expect(r.json()).toMatchObject({ closed_parent: true });
    expect(calls("bd").filter((line) => line.includes("\tclose "))).toEqual([]);
  });

  test("fails the node when bd refuses to close the epic and it is still open", () => {
    show("p.1", shown("p.1", "closed"));
    show("p", [{ id: "p", status: "open" }]);
    list("p", [listed("p.1", "closed")], true);
    const r = run(["bun", LAND], { ...inputs(), BD_EXIT_close: "1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("bd close p exited 1");
  });

  test.each([
    ["an unknown verdict", { INPUTS_VERDICT: "maybe" }, "verdict must be"],
    ["a wave that is not JSON", { INPUTS_WAVE: "p.1" }, "wave is not JSON"],
    ["a wave that is not a list", { INPUTS_WAVE: '"p.1"' }, "wave must be a JSON array"],
  ])("refuses %s", (_name, extra, message) => {
    const r = run(["bun", LAND], inputs(extra));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(message);
  });
});

describe("apply-seams", () => {
  test("is implement-in-waves's settling, for a wave of one", () => {
    const r = run(["bun", APPLY_SEAMS], {
      INPUTS_BEADS_DIR: "/b",
      INPUTS_CANDIDATES: '["p.1"]',
      INPUTS_PROPOSAL: JSON.stringify({ wave: ["p.1"], seams: [{ id: "p.1", seams: "s", scenarios: "c" }], not_this_epic: [] }),
      WORKFLOW_ID: "w",
      BD_OUT_show: output("bd-show", '[{"notes":""}]'),
    });
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ beads: ["p.1"], tried: ["p.1"] });
    expect(calls("bd").some((line) => line.includes("update p.1"))).toBe(true);
  });
});

describe("plan", () => {
  // Stub archon keeps a copy of the trigger file `trigger add` was handed,
  // since plan writes it to a temp file of its own.
  function keepTriggerFiles() {
    const real = join(bin, "archon");
    writeFileSync(join(bin, "archon-stub"), readFileSync(real));
    chmodSync(join(bin, "archon-stub"), 0o755);
    writeFileSync(real, `#!/bin/bash\n[ "$1 $2" = "trigger add" ] && cp "$3" "${bin}/added-trigger.json"\nexec "${bin}/archon-stub" "$@"\n`);
    chmodSync(real, 0o755);
  }
  const trigger = () => JSON.parse(readFileSync(join(bin, "added-trigger.json"), "utf8"));
  const inputs = (extra: Record<string, string> = {}) => ({
    INPUTS_PARENT: "p",
    INPUTS_BEADS_DIR: "/tracker/.beads",
    WORKFLOW_ID: "plan-run",
    ARCHON_CLI_COMMAND: '["archon"]',
    ARCHON_TRIGGER_HOST: "box",
    ...extra,
  });
  function epic() {
    runRecord("plan-run");
    byArgs("archon", "trigger whoami --json", JSON.stringify({ runAsUserId: "user-7", cliIdentity: "trevor" }));
    list("p", [
      listed("p.1", "open"),
      listed("p.2", "open"),
      listed("p.3", "open", ["p.1", "p.2"]),
      listed("p.4", "open", ["out.1"]),
      listed("p.5", "in_progress", [], { assignee: "archon" }),
      listed("p.6", "open"),
      listed("p.7", "closed"),
      listed("p.8", "open", ["p.7"]),
    ], true);
    show("out.1", [{ id: "out.1", status: "open" }]);
    for (const id of ["p.1", "p.2", "p.8"]) list(id, []);
    list("p.6", [{ id: "p.6.1", parent: "p.6", status: "open" }]);
    for (const id of ["p.1", "p.2", "p.8"]) {
      byArgs(
        "archon",
        `workflow run --workflow start-slice --project proj-1 --item ${id} --no-follow --json --input bead=${id} --input beads_dir=/tracker/.beads`,
        JSON.stringify({ ok: true, runId: `run-${id}` }),
      );
    }
    byArgs("archon", "link record --project proj-1 --item p.3 --kind depends_on --to p.1 --json", '{"ok":true}');
    byArgs("archon", "link record --project proj-1 --item p.3 --kind depends_on --to p.2 --json", '{"ok":true}');
    byArgs("archon", "link record --project proj-1 --item p.8 --kind depends_on --to p.7 --json", '{"ok":true}');
  }

  test("links the blockers inside the epic, starts what is ready and reports the rest", () => {
    keepTriggerFiles();
    epic();
    const r = run(["bun", PLAN], inputs());
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({
      linked: [{ bead: "p.3", blocker: "p.1" }, { bead: "p.3", blocker: "p.2" }, { bead: "p.8", blocker: "p.7" }],
      external: [{ bead: "p.4", blocker: "out.1", status: "open" }],
      trigger: "slice-pipeline-proj-1",
      started: [{ bead: "p.1", run: "run-p.1" }, { bead: "p.2", run: "run-p.2" }, { bead: "p.8", run: "run-p.8" }],
      waiting: [{ bead: "p.3", on: ["p.1", "p.2"] }, { bead: "p.4", on: ["out.1"] }],
      skipped: [
        { bead: "p.5", reason: "in_progress, claimed by archon" },
        { bead: "p.6", reason: "has open children of its own; plan it as an epic" },
      ],
      closed_parent: false,
    });
    expect(starts()).toEqual(["p.1", "p.2", "p.8"].map((id) =>
      `workflow run --workflow start-slice --project proj-1 --item ${id} --no-follow --json --input bead=${id} --input beads_dir=/tracker/.beads`));
  });

  test("registers the trigger that starts a merged slice's freed siblings in this checkout", () => {
    keepTriggerFiles();
    epic();
    run(["bun", PLAN], inputs());
    expect(trigger()).toEqual({
      version: 1,
      sourceInstanceId: "slice-pipeline-proj-1",
      binding: {
        bindingId: "slice-pipeline-proj-1",
        bindingRevision: null,
        hostId: "box",
        runAsUserId: "user-7",
        resource: "slice-pipeline",
        overlap: "queue",
        launch: { cwd: bin, workflowName: "start-slice", inputs: { beads_dir: "/tracker/.beads" }, isolation: { kind: "default" } },
      },
      on: {
        runEnded: {
          workflowName: "start-slice",
          outcome: "merged",
          linked: { kind: "depends_on", holder: "from", items: "/unblocked" },
          inputs: { bead: { entry: "" } },
        },
      },
    });
    // The trigger goes in before anything starts, so no early merge is missed.
    const argv = calls("archon").map((line) => line.split("\t")[1]);
    expect(argv.findIndex((a) => a.startsWith("trigger add "))).toBeLessThan(argv.findIndex((a) => a.startsWith("workflow run ")));
  });

  test("closes an epic whose children are all closed", () => {
    runRecord("plan-run");
    byArgs("archon", "trigger whoami --json", JSON.stringify({ runAsUserId: "user-7" }));
    list("p", [listed("p.1", "closed")], true);
    show("p", [{ id: "p", status: "open" }]);
    const r = run(["bun", PLAN], inputs());
    expect(r.json()).toMatchObject({ started: [], closed_parent: true });
    expect(calls("bd")).toContain("/tracker/.beads\tclose p --reason every child closed; closed by plan-epic run plan-run");
  });

  test("fails the node when a start is refused, rather than reporting a child as started", () => {
    epic();
    byArgs("archon", "workflow run --workflow start-slice --project proj-1 --item p.1 --no-follow --json --input bead=p.1 --input beads_dir=/tracker/.beads",
      '{"ok":false,"refusal":{"code":"x","message":"no such workflow"}}', 2);
    const r = run(["bun", PLAN], inputs());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("starting p.1 exited 2");
    expect(r.stderr).toContain("no such workflow");
  });

  test("fails the node when a link is refused", () => {
    epic();
    byArgs("archon", "link record --project proj-1 --item p.3 --kind depends_on --to p.1 --json", '{"ok":false}', 2);
    const r = run(["bun", PLAN], inputs());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("linking p.3 to its blocker p.1 exited 2");
    expect(starts()).toEqual([]);
  });

  test("fails the node when the run's record names no project", () => {
    byArgs("archon", "workflow get plan-run --json", JSON.stringify({ id: "plan-run" }), 0);
    const r = run(["bun", PLAN], inputs());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("names no project");
  });
});

describe("workflow wiring", () => {
  const load = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, `workflows/${name}/${name}.yaml`), "utf8")) as any;
  const start = load("start-slice");
  const plan = load("plan-epic");
  const gate = load("seam-gate");
  const node = (wf: any, id: string) => wf.nodes.find((n: any) => n.id === id);
  const envName = (name: string) => `INPUTS_${name.toUpperCase()}`;

  test.each([["check", CHECK], ["land", LAND]])("every input %s reads is bound", (id, path) => {
    const bound = new Set([...Object.keys(start.inputs), ...Object.keys(node(start, id).with ?? {})].map(envName));
    const read = [...readFileSync(path, "utf8").matchAll(/INPUTS_[A-Z_]+/g)].map((m) => m[0]);
    expect(read.filter((name) => !bound.has(name))).toEqual([]);
  });

  test("plan reads only plan-epic's inputs", () => {
    const bound = new Set(Object.keys(plan.inputs).map(envName));
    const read = [...readFileSync(PLAN, "utf8").matchAll(/INPUTS_[A-Z_]+/g)].map((m) => m[0]);
    expect(read.filter((name) => !bound.has(name))).toEqual([]);
  });

  test("both includes of the seam gate bind its required inputs and nothing it does not declare", () => {
    const required = Object.entries(gate.inputs).filter(([, spec]: any) => spec.required).map(([name]) => name);
    const waves = load("implement-in-waves");
    for (const wf of [start, waves]) {
      const seams = node(wf, "seams");
      expect(seams.include).toBe("seam-gate");
      expect(Object.keys(seams.with).filter((name) => !(name in gate.inputs))).toEqual([]);
      expect(required.filter((name) => !(name in seams.with))).toEqual([]);
    }
    expect(node(start, "seams").with).toEqual({
      candidates: "$check.output.candidates",
      beads_dir: "$INPUTS.beads_dir",
      in_flight: "$check.output.in_flight",
    });
  });

  test("the run's outcome is land's, and the trigger's outcome is one land can end with", () => {
    expect(start.returns).toEqual({ node: "land", outcome: "outcome", ends: ["merged", "closed"] });
    const outcomes = node(start, "land").output_format.properties.outcome.enum;
    expect(outcomes).toContain("merged");
    expect(start.returns.ends.filter((o: string) => !outcomes.includes(o))).toEqual([]);
    expect(node(start, "check").output_format.properties.verdict.enum.filter((v: string) => v !== "ready" && !outcomes.includes(v))).toEqual([]);
    expect(start.resource).toEqual({ name: "slice-pipeline", capacity: 3 });
  });

  test("check's, land's and plan's real outputs are what each declares", () => {
    show("p.2", shown("p.2", "closed"));
    const checked = run(["bun", CHECK], { INPUTS_BEAD: "p.2", INPUTS_BEADS_DIR: "/b" });
    expect(Object.keys(checked.json()).sort()).toEqual([...node(start, "check").output_format.required].sort());

    const landed = run(["bun", LAND], { INPUTS_BEAD: "p.2", INPUTS_BEADS_DIR: "/b", INPUTS_VERDICT: "closed", INPUTS_WAVE: "[]" });
    expect(Object.keys(landed.json()).sort()).toEqual([...node(start, "land").output_format.required].sort());
    expect(node(start, "land").with).toEqual({ verdict: "$check.output.verdict", wave: "$apply-seams.output.beads" });
    expect(node(start, "slices").fan_out.items).toBe("$apply-seams.output.beads");

    runRecord("w");
    byArgs("archon", "trigger whoami --json", JSON.stringify({ runAsUserId: "u" }));
    list("p", [], true);
    const planned = run(["bun", PLAN], { INPUTS_PARENT: "p", INPUTS_BEADS_DIR: "/b", WORKFLOW_ID: "w", ARCHON_CLI_COMMAND: '["archon"]' });
    expect(Object.keys(planned.json()).sort()).toEqual([...node(plan, "plan").output_format.required].sort());
  });
});
