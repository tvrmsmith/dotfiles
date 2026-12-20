// Decides whether start-slice builds its bead now. Prints {bead, parent,
// verdict, reason, candidates}:
//
//   ready    open, unclaimed, every blocker closed, and no open child of its
//            own. candidates is [bead], the slice to dispatch; the slice
//            plans its own seams (implement-slice's siblings node).
//   waiting  a blocker is still open. The run ends and the last blocker's
//            start-slice starts this bead again when it merges.
//   closed   already closed: a second start of a bead that merged ends here.
//   skipped  claimed, or holding open children of its own, which bd would
//            refuse to close under it.
//
// Reads INPUTS_* directly so `bun test` can run it with a stub `bd` on PATH.

function refuse(reason: string): never {
  console.error(`start-slice check: ${reason}`);
  process.exit(1);
}

const bead = process.env.INPUTS_BEAD ?? "";
const beadsDir = process.env.INPUTS_BEADS_DIR ?? "";
if (bead === "") refuse("bead is empty");
if (beadsDir === "") refuse("beads_dir is empty");
const env = { ...process.env, BEADS_DIR: beadsDir };

function bdJson(args: string[]): unknown {
  const bd = Bun.spawnSync(["bd", ...args], { env, stderr: "pipe" });
  if (bd.exitCode !== 0) refuse(`bd ${args.join(" ")} exited ${bd.exitCode}: ${bd.stderr.toString().trim()}`);
  try {
    return JSON.parse(bd.stdout.toString() || "[]");
  } catch {
    refuse(`bd ${args.join(" ")} printed something other than JSON`);
  }
}

interface Shown {
  id?: unknown;
  status?: unknown;
  assignee?: unknown;
  parent?: unknown;
  dependencies?: Array<{ id?: unknown; status?: unknown; dependency_type?: unknown }>;
}
interface Listed {
  id?: unknown;
  status?: unknown;
  assignee?: unknown;
  parent?: unknown;
  dependencies?: Array<{ depends_on_id?: unknown; type?: unknown }>;
}

function show(id: string): Shown {
  const shown = bdJson(["show", id, "--json"]);
  if (!Array.isArray(shown) || shown.length === 0) refuse(`bd show ${id} found nothing`);
  return shown[0] as Shown;
}

// Children not closed, one level down: bd's --parent matches every descendant.
function openChildren(id: string): Listed[] {
  const listed = bdJson(["list", "--parent", id, "--json", "--limit", "0"]);
  if (!Array.isArray(listed)) refuse(`bd list --parent ${id} printed JSON that is not a list`);
  return (listed as Listed[]).filter((row) => row.parent === id);
}

function print(verdict: string, reason: string, parent: string) {
  const candidates = verdict === "ready" ? [bead] : [];
  console.log(JSON.stringify({ bead, parent, verdict, reason, candidates }));
}

const shown = show(bead);
const parent = typeof shown.parent === "string" ? shown.parent : "";
const status = String(shown.status ?? "");
const assignee = String(shown.assignee ?? "");
const openBlockers = (shown.dependencies ?? [])
  .filter((dep) => dep.dependency_type === "blocks" && dep.status !== "closed")
  .map((dep) => String(dep.id));

if (status === "closed") {
  print("closed", `${bead} is already closed`, parent);
} else if (status !== "open" || assignee !== "") {
  print("skipped", `${bead} is ${status}${assignee ? `, claimed by ${assignee}` : ""}, so another run is on it`, parent);
} else if (openChildren(bead).length > 0) {
  print("skipped", `${bead} has open children of its own; plan it as an epic instead`, parent);
} else if (openBlockers.length > 0) {
  print("waiting", `${bead} waits on ${openBlockers.join(", ")}`, parent);
} else {
  print("ready", `every blocker of ${bead} is closed`, parent);
}
