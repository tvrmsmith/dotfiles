// Says whether this slice plans its own seams, and against which siblings.
// Prints {plan, candidates, in_flight}.
//
// With plan_seams false, the default, it reads nothing: candidates is [bead]
// and the seam gate is skipped, because the caller already settled the seams
// (implement-in-waves plans a whole wave before it dispatches any slice).
//
// With plan_seams true, as start-slice runs it, in_flight lists the bead's
// open siblings that are being built (claimed) or could start alongside it
// (every blocker closed), so the seam gate checks the proposal for collisions
// with them. A bead with no parent has no siblings.
//
// Reads INPUTS_* directly so `bun test` can run it with a stub `bd` on PATH.

function refuse(reason: string): never {
  console.error(`implement-slice siblings: ${reason}`);
  process.exit(1);
}

const bead = process.env.INPUTS_BEAD ?? "";
const beadsDir = process.env.INPUTS_BEADS_DIR ?? "";
const planSeams = process.env.INPUTS_PLAN_SEAMS || "false";
if (bead === "") refuse("bead is empty");
if (beadsDir === "") refuse("beads_dir is empty");
if (planSeams !== "true" && planSeams !== "false") refuse(`plan_seams must be true or false, not ${planSeams}`);

function print(plan: boolean, inFlight: string[]) {
  console.log(JSON.stringify({ plan, candidates: [bead], in_flight: inFlight }));
}

if (planSeams === "false") {
  print(false, []);
  process.exit(0);
}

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

interface Listed {
  id?: unknown;
  status?: unknown;
  assignee?: unknown;
  parent?: unknown;
  dependencies?: Array<{ depends_on_id?: unknown; type?: unknown }>;
}

const shown = bdJson(["show", bead, "--json"]);
if (!Array.isArray(shown) || shown.length === 0) refuse(`bd show ${bead} found nothing`);
const parent = (shown[0] as { parent?: unknown }).parent;

let inFlight: string[] = [];
if (typeof parent === "string" && parent !== "") {
  // Siblings come from one list of the parent's children, closed ones
  // included, so a blocker's status is read from the same snapshot. A blocker
  // outside the epic is not in it and counts as open: such a sibling cannot
  // start alongside this bead without a plan-epic rerun.
  const listed = bdJson(["list", "--parent", parent, "--all", "--json", "--limit", "0"]);
  if (!Array.isArray(listed)) refuse(`bd list --parent ${parent} printed JSON that is not a list`);
  const siblings = (listed as Listed[]).filter((row) => row.parent === parent && row.id !== bead);
  const statusOf = new Map(siblings.map((row) => [String(row.id), String(row.status)]));
  inFlight = siblings
    .filter((row) => {
      if (row.status === "in_progress") return true;
      if (row.status !== "open" || String(row.assignee ?? "") !== "") return false;
      return (row.dependencies ?? [])
        .filter((dep) => dep.type === "blocks")
        .every((dep) => statusOf.get(String(dep.depends_on_id)) === "closed");
    })
    .map((row) => String(row.id));
}
print(true, inFlight);
