// Drives implement-slice's seam-planning scripts as the engine runs them,
// with `bd` replaced by a stub on PATH, and holds the workflow's YAML to what
// the scripts read and print.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bin, byArgs, calls, output, run, useStubs } from "./helpers/script-stubs.ts";

const ROOT = resolve(import.meta.dir, "..");
const SIBLINGS = join(ROOT, "workflows/implement-slice/scripts/siblings.ts");
const APPLY_SEAMS = join(ROOT, "workflows/implement-slice/scripts/apply-seams.ts");

useStubs("implement-slice-test");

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

describe("siblings", () => {
  const inputs = { INPUTS_BEAD: "p.2", INPUTS_BEADS_DIR: "/tracker/.beads", INPUTS_PLAN_SEAMS: "true" };

  test("with plan_seams off it plans nothing and reads nothing", () => {
    const r = run(["bun", SIBLINGS], { ...inputs, INPUTS_PLAN_SEAMS: "false" });
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ plan: false, candidates: ["p.2"], in_flight: [] });
    expect(calls("bd")).toEqual([]);
  });

  test("plan_seams defaults to off when the input is empty", () => {
    const r = run(["bun", SIBLINGS], { ...inputs, INPUTS_PLAN_SEAMS: "" });
    expect(r.json()).toMatchObject({ plan: false });
  });

  test("with plan_seams on, the claimed siblings and those free to start alongside are in flight", () => {
    byArgs("bd", "show p.2 --json", JSON.stringify([{ id: "p.2", status: "open", parent: "p" }]));
    byArgs("bd", "list --parent p --all --json --limit 0", JSON.stringify([
      listed("p.1", "closed"),
      listed("p.2", "open", ["p.1"]),
      listed("p.3", "in_progress", [], { assignee: "archon" }),
      listed("p.4", "open", ["p.1"]),
      listed("p.5", "open", ["p.2"]), // waits on this bead
      listed("p.6", "open", ["outside.1"]), // a blocker outside the epic, still open
      listed("p.8", "open", ["outside.2"]), // a blocker outside the epic, closed
      listed("p.7", "open", [], { assignee: "sam" }), // claimed by hand, not started
      { id: "p.4.1", status: "open", parent: "p.4", dependencies: [] }, // a grandchild
    ]));
    byArgs("bd", "show outside.1 --json", JSON.stringify([{ id: "outside.1", status: "open" }]));
    byArgs("bd", "show outside.2 --json", JSON.stringify([{ id: "outside.2", status: "closed" }]));
    const r = run(["bun", SIBLINGS], inputs);
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ plan: true, candidates: ["p.2"], in_flight: ["p.3", "p.4", "p.8"] });
    expect(calls("bd").every((line) => line.startsWith("/tracker/.beads\t"))).toBe(true);
  });

  test("a bead with no parent plans against no siblings", () => {
    byArgs("bd", "show p.2 --json", JSON.stringify([{ id: "p.2", status: "open" }]));
    const r = run(["bun", SIBLINGS], inputs);
    expect(r.json()).toEqual({ plan: true, candidates: ["p.2"], in_flight: [] });
    expect(calls("bd")).toEqual(["/tracker/.beads\tshow p.2 --json"]);
  });

  test("fails the node when bd fails, rather than planning against siblings it could not read", () => {
    const r = run(["bun", SIBLINGS], { ...inputs, BD_EXIT: "3" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("bd show p.2 --json exited 3");
  });

  test.each([
    ["an empty bead", { INPUTS_BEAD: "" }, "bead is empty"],
    ["an empty beads_dir", { INPUTS_BEADS_DIR: "" }, "beads_dir is empty"],
    ["a plan_seams that is not true or false", { INPUTS_PLAN_SEAMS: "yes" }, "plan_seams must be true or false"],
  ])("refuses %s", (_name, extra, message) => {
    const r = run(["bun", SIBLINGS], { ...inputs, ...extra });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(message);
    expect(calls("bd")).toEqual([]);
  });
});

describe("apply-seams", () => {
  const inputs = (extra: Record<string, string> = {}) => ({
    INPUTS_BEAD: "p.1",
    INPUTS_BEADS_DIR: "/b",
    INPUTS_CANDIDATES: '["p.1"]',
    INPUTS_PLAN: "true",
    WORKFLOW_ID: "slice-run",
    BD_OUT_show: output("bd-show", '[{"notes":""}]'),
    ...extra,
  });
  const proposal = (wave: string[], moved: string[] = []) =>
    JSON.stringify({ wave, seams: wave.map((id) => ({ id, seams: "s", scenarios: "c" })), not_this_epic: moved });

  test("with no plan, the bead is dispatched as it is and nothing is written", () => {
    const r = run(["bun", APPLY_SEAMS], inputs({ INPUTS_PLAN: "false", INPUTS_PROPOSAL: "{}" }));
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ beads: ["p.1"], dispatch: true });
    expect(calls("bd")).toEqual([]);
  });

  test("an approved proposal lands in the notes under implement-slice's header, and the bead is dispatched", () => {
    const r = run(["bun", APPLY_SEAMS], inputs({ INPUTS_PROPOSAL: proposal(["p.1"]) }));
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ beads: ["p.1"], dispatch: true });
    expect(readFileSync(join(bin, "bd.log"), "utf8")).toContain(
      "/b\tupdate p.1 --append-notes Seams agreed in implement-slice run slice-run:\ns\n\nScenarios agreed in implement-slice run slice-run:\nc\n",
    );
  });

  test("a bead the gate dropped is not dispatched, and nothing is written", () => {
    const r = run(["bun", APPLY_SEAMS], inputs({ INPUTS_PROPOSAL: proposal([]) }));
    expect(r.json()).toEqual({ beads: [], dispatch: false });
    expect(calls("bd")).toEqual([]);
  });

  test("a bead the gate took out of its epic is not dispatched, and loses its parent", () => {
    const r = run(["bun", APPLY_SEAMS], inputs({ INPUTS_PROPOSAL: proposal([], ["p.1"]) }));
    expect(r.json()).toEqual({ beads: [], dispatch: false });
    expect(calls("bd")).toEqual(["/b\tupdate p.1 --parent"]);
  });

  test("fails the node on a proposal nobody approved, with the settling's reason", () => {
    const r = run(["bun", APPLY_SEAMS], inputs({ INPUTS_PROPOSAL: JSON.stringify({ wave: ["p.1"], seams: [], not_this_epic: [] }) }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the proposal has no seams for p.1");
    expect(calls("bd")).toEqual([]);
  });

  test("refuses a plan that is not true or false", () => {
    const r = run(["bun", APPLY_SEAMS], inputs({ INPUTS_PLAN: "" }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("plan must be true or false");
  });
});

describe("workflow wiring", () => {
  const slice = Bun.YAML.parse(readFileSync(join(ROOT, "workflows/implement-slice/implement-slice.yaml"), "utf8")) as any;
  const node = (id: string) => slice.nodes.find((n: any) => n.id === id);
  const envName = (name: string) => `INPUTS_${name.toUpperCase()}`;

  test.each([["siblings", SIBLINGS], ["apply-seams", APPLY_SEAMS]])("every input %s reads is bound", (id, path) => {
    const bound = new Set([...Object.keys(slice.inputs), ...Object.keys(node(id).with ?? {})].map(envName));
    const read = [...readFileSync(path, "utf8").matchAll(/INPUTS_[A-Z_]+/g)].map((m) => m[0]);
    expect(read.filter((name) => !bound.has(name))).toEqual([]);
  });

  test("the settling apply-seams runs reads only what implement-slice binds, or has a default for", () => {
    const waves = join(ROOT, "workflows/implement-in-waves/scripts/apply-seams.ts");
    const bound = new Set([...Object.keys(slice.inputs), ...Object.keys(node("apply-seams").with)].map(envName));
    const read = [...readFileSync(waves, "utf8").matchAll(/INPUTS_[A-Z_]+/g)].map((m) => m[0]);
    // tried defaults to [] there, and a slice of one carries no chain.
    expect(read.filter((name) => !bound.has(name))).toEqual(["INPUTS_TRIED"]);
  });

  test("seam planning is off unless the caller turns it on", () => {
    expect(slice.inputs.plan_seams.default).toBe("false");
    expect(node("seams").when).toBe("$siblings.output.plan == true");
    expect(node("seams").include).toBe("seam-gate");
  });

  test("the slice is claimed only when apply-seams dispatches it, and release still needs the claim", () => {
    expect(node("claim").depends_on).toEqual(["apply-seams"]);
    expect(node("claim").when).toBe("$apply-seams.output.dispatch == true");
    expect(node("release").depends_on).toContain("claim");
    expect(node("release").trigger_rule).toBeUndefined();
    expect(node("apply-seams").with).toEqual({
      plan: "$siblings.output.plan",
      candidates: "$siblings.output.candidates",
      proposal: { from: "$seams.output", if_skipped: "{}" },
    });
  });

  test("siblings' and apply-seams' real outputs are what each declares", () => {
    const planned = run(["bun", SIBLINGS], { INPUTS_BEAD: "p.1", INPUTS_BEADS_DIR: "/b", INPUTS_PLAN_SEAMS: "false" });
    expect(Object.keys(planned.json()).sort()).toEqual([...node("siblings").output_format.required].sort());
    const applied = run(["bun", APPLY_SEAMS], { INPUTS_BEAD: "p.1", INPUTS_BEADS_DIR: "/b", INPUTS_PLAN: "false" });
    expect(Object.keys(applied.json()).sort()).toEqual([...node("apply-seams").output_format.required].sort());
  });
});
