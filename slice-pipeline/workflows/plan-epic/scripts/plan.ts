// Sets an epic going under start-slice: records the order bd keeps between
// its children in Archon, registers the trigger that starts a child the
// moment its last blocker merges, and starts every child that is ready now.
// Prints {linked, external, trigger, started, waiting, skipped, closed_parent}.
//
// Running it again is safe, and is how an epic picks up a change: links and
// the trigger file are recorded once each, a child already being built is
// claimed and so skipped, and a second start of a child queues behind the
// first, whose check then skips it. Rerun it after adding a child or a
// blocker, after a blocker outside the epic closes, or to retry a child whose
// slice was released.
//
// Reaches Archon through ARCHON_CLI_COMMAND and bd from PATH, so `bun test`
// can point both at stubs.

import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

function refuse(reason: string): never {
  console.error(`plan-epic plan: ${reason}`);
  process.exit(1);
}

const parent = process.env.INPUTS_PARENT ?? "";
const beadsDir = process.env.INPUTS_BEADS_DIR ?? "";
if (parent === "") refuse("parent is empty");
if (beadsDir === "") refuse("beads_dir is empty");
const runId = process.env.WORKFLOW_ID ?? "";
if (runId === "") refuse("WORKFLOW_ID is unset, so the run's project is unknown");
const env = { ...process.env, BEADS_DIR: beadsDir };

let cli: string[] = [];
try {
  cli = JSON.parse(process.env.ARCHON_CLI_COMMAND ?? "");
} catch {
  refuse("ARCHON_CLI_COMMAND is not a JSON command line");
}
if (!Array.isArray(cli) || cli.length === 0) refuse("ARCHON_CLI_COMMAND is empty");

// What a refused command said. `--json` puts Archon's refusal on stdout, so
// stdout stands in when stderr is empty.
function said(result: { stdout: Buffer; stderr: Buffer }): string {
  return result.stderr.toString().trim() || result.stdout.toString().trim();
}

function archonJson(args: string[], what: string): Record<string, unknown> {
  const run = Bun.spawnSync([...cli, ...args], { stderr: "pipe" });
  if (run.exitCode !== 0) refuse(`${what} exited ${run.exitCode}: ${said(run)}`);
  try {
    return JSON.parse(run.stdout.toString());
  } catch {
    refuse(`${what} printed something other than JSON: ${run.stdout.toString().trim()}`);
  }
}

function bdJson(args: string[]): unknown {
  const bd = Bun.spawnSync(["bd", ...args], { env, stderr: "pipe" });
  if (bd.exitCode !== 0) refuse(`bd ${args.join(" ")} exited ${bd.exitCode}: ${bd.stderr.toString().trim()}`);
  try {
    return JSON.parse(bd.stdout.toString() || "[]");
  } catch {
    refuse(`bd ${args.join(" ")} printed something other than JSON`);
  }
}

interface Bead {
  id?: unknown;
  status?: unknown;
  assignee?: unknown;
  parent?: unknown;
  dependencies?: Array<{ depends_on_id?: unknown; type?: unknown }>;
}

function children(id: string, all: boolean): Bead[] {
  const listed = bdJson(["list", "--parent", id, ...(all ? ["--all"] : []), "--json", "--limit", "0"]);
  if (!Array.isArray(listed)) refuse(`bd list --parent ${id} printed JSON that is not a list`);
  return (listed as Bead[]).filter((row) => row.parent === id);
}

function statusOfShown(id: string): string {
  const shown = bdJson(["show", id, "--json"]);
  if (!Array.isArray(shown) || shown.length === 0) refuse(`bd show ${id} found nothing`);
  return String((shown[0] as Bead).status);
}

// The project this run belongs to: links, the trigger and the starts all live
// in it, and the trigger launches in its checkout.
const record = archonJson(["workflow", "get", runId, "--json"], `reading run ${runId}`);
const project = record.codebase_id;
if (typeof project !== "string" || project === "") refuse(`run ${runId}'s record names no project`);

const kids = children(parent, true);
const statusOf = new Map(kids.map((row) => [String(row.id), String(row.status)]));
const outside = new Map<string, string>();
function statusOfAny(id: string): string {
  const known = statusOf.get(id);
  if (known !== undefined) return known;
  if (!outside.has(id)) outside.set(id, statusOfShown(id));
  return outside.get(id) as string;
}
const blockersOf = (row: Bead) =>
  (row.dependencies ?? []).filter((dep) => dep.type === "blocks").map((dep) => String(dep.depends_on_id));
const open = kids.filter((row) => row.status !== "closed");

// Every open child's blockers inside the epic become depends_on links, the
// edges the trigger follows. A blocker outside the epic gets none: nothing
// here builds it, so its close starts nothing, and the report names it.
const linked: Array<{ bead: string; blocker: string }> = [];
const external: Array<{ bead: string; blocker: string; status: string }> = [];
for (const row of open) {
  const bead = String(row.id);
  for (const blocker of blockersOf(row)) {
    if (statusOf.has(blocker)) {
      archonJson(
        ["link", "record", "--project", project, "--item", bead, "--kind", "depends_on", "--to", blocker, "--json"],
        `linking ${bead} to its blocker ${blocker}`,
      );
      linked.push({ bead, blocker });
    } else {
      external.push({ bead, blocker, status: statusOfAny(blocker) });
    }
  }
}

// One trigger per project: a start-slice that ends merged starts a start-slice
// for each bead its result names under /unblocked that is linked to the
// ended run's bead. Starts take a slot of the slice-pipeline resource and
// queue when all are taken. The file is replaced each time, which picks up a
// change of checkout, host or user.
const whoami = archonJson(["trigger", "whoami", "--json"], "reading this user's id");
if (typeof whoami.runAsUserId !== "string" || whoami.runAsUserId === "") refuse("trigger whoami named no user id");
const hostId = process.env.ARCHON_TRIGGER_HOST?.trim() || hostname().trim();
if (hostId === "") refuse("this machine's host name is empty; set ARCHON_TRIGGER_HOST");
const bindingId = `slice-pipeline-${project}`;
const trigger = {
  version: 1,
  sourceInstanceId: bindingId,
  binding: {
    bindingId,
    bindingRevision: null,
    hostId,
    runAsUserId: whoami.runAsUserId,
    resource: "slice-pipeline",
    overlap: "queue",
    launch: {
      cwd: process.cwd(),
      workflowName: "start-slice",
      inputs: { beads_dir: beadsDir },
      isolation: { kind: "default" },
    },
  },
  on: {
    runEnded: {
      workflowName: "start-slice",
      outcome: "merged",
      linked: { kind: "depends_on", holder: "from", items: "/unblocked" },
      inputs: { bead: { entry: "" } },
    },
  },
};
const file = join(mkdtempSync(join(tmpdir(), "plan-epic-")), `${bindingId}.json`);
writeFileSync(file, `${JSON.stringify(trigger, null, 2)}\n`);
const add = Bun.spawnSync([...cli, "trigger", "add", file], { stderr: "pipe" });
if (add.exitCode !== 0) refuse(`registering the trigger exited ${add.exitCode}: ${said(add)}`);

// Ready now: open, unclaimed, every blocker closed, and no open child of its
// own (bd would refuse to close it under its slice).
const started: Array<{ bead: string; run: string }> = [];
const waiting: Array<{ bead: string; on: string[] }> = [];
const skipped: Array<{ bead: string; reason: string }> = [];
for (const row of open) {
  const bead = String(row.id);
  const assignee = String(row.assignee ?? "");
  if (row.status !== "open" || assignee !== "") {
    skipped.push({ bead, reason: `${row.status}${assignee ? `, claimed by ${assignee}` : ""}` });
    continue;
  }
  const blocking = blockersOf(row).filter((blocker) => statusOfAny(blocker) !== "closed");
  if (blocking.length > 0) {
    waiting.push({ bead, on: blocking });
    continue;
  }
  if (children(bead, false).length > 0) {
    skipped.push({ bead, reason: "has open children of its own; plan it as an epic" });
    continue;
  }
  const ack = archonJson(
    [
      "workflow", "run", "--workflow", "start-slice", "--project", project, "--item", bead,
      "--no-follow", "--json",
      "--input", `bead=${bead}`,
      "--input", `beads_dir=${beadsDir}`,
    ],
    `starting ${bead}`,
  );
  if (typeof ack.runId !== "string" || ack.runId === "") refuse(`starting ${bead} acknowledged no runId`);
  started.push({ bead, run: ack.runId });
}

// An epic whose children are all closed is done; close it here, since no
// start-slice is left to.
let closedParent = false;
if (kids.length > 0 && open.length === 0) {
  if (statusOfShown(parent) !== "closed") {
    const close = Bun.spawnSync(
      ["bd", "close", parent, "--reason", `every child closed; closed by plan-epic run ${runId}`],
      { env, stderr: "pipe", stdout: "pipe" },
    );
    if (close.exitCode !== 0) refuse(`bd close ${parent} exited ${close.exitCode}: ${close.stderr.toString().trim()}`);
  }
  closedParent = true;
}

console.log(JSON.stringify({ linked, external, trigger: bindingId, started, waiting, skipped, closed_parent: closedParent }));
