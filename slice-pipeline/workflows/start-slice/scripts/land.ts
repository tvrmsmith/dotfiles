// Says where start-slice's bead landed and which of its dependents it freed.
// Prints {outcome, bead, parent, unblocked, closed_parent, reason}:
//
//   merged      the slice closed the bead. unblocked lists the parent's open,
//               unclaimed children that waited on this bead and whose every
//               blocker is now closed; the slice-pipeline trigger starts a
//               start-slice for each of them. When no child of the parent is
//               left open, the parent is closed.
//   not_merged  a slice ran and the bead is still open: it was released, its
//               review failed and left it claimed, or its seam gate held it
//               back, which leaves it open and unclaimed like a release.
//   held        the slice's seam gate took the bead out of its epic.
//   waiting     check found an open blocker. Nothing ran.
//   closed      check found the bead already closed. Nothing ran.
//   skipped     check found the bead claimed, or holding open children.
//
// Only merged starts anything. Every slice closes its bead before this runs,
// so when two last blockers of one bead finish together, the later of the two
// sees both closed and names it. Both may: the second start of the same bead
// queues behind the first and its check then skips it.
//
// Reads INPUTS_* directly so `bun test` can run it with a stub `bd` on PATH.

function refuse(reason: string): never {
  console.error(`start-slice land: ${reason}`);
  process.exit(1);
}

const bead = process.env.INPUTS_BEAD ?? "";
const beadsDir = process.env.INPUTS_BEADS_DIR ?? "";
const verdict = process.env.INPUTS_VERDICT ?? "";
// The parent check read before the slice ran: a bead that had one and has
// none now was taken out of its epic by the seam gate.
const epic = process.env.INPUTS_EPIC ?? "";
if (bead === "") refuse("bead is empty");
if (beadsDir === "") refuse("beads_dir is empty");
if (!["ready", "waiting", "closed", "skipped"].includes(verdict)) refuse(`verdict must be ready, waiting, closed or skipped, not ${verdict}`);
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

interface Bead {
  id?: unknown;
  status?: unknown;
  assignee?: unknown;
  parent?: unknown;
  dependencies?: Array<{ id?: unknown; status?: unknown; depends_on_id?: unknown; type?: unknown }>;
}

function show(id: string): Bead {
  const shown = bdJson(["show", id, "--json"]);
  if (!Array.isArray(shown) || shown.length === 0) refuse(`bd show ${id} found nothing`);
  return shown[0] as Bead;
}

function children(id: string, all: boolean): Bead[] {
  const listed = bdJson(["list", "--parent", id, ...(all ? ["--all"] : []), "--json", "--limit", "0"]);
  if (!Array.isArray(listed)) refuse(`bd list --parent ${id} printed JSON that is not a list`);
  return (listed as Bead[]).filter((row) => row.parent === id);
}

function print(outcome: string, reason: string, parent: string, unblocked: string[] = [], closedParent = false) {
  console.log(JSON.stringify({ outcome, bead, parent, unblocked, closed_parent: closedParent, reason }));
}

const shown = show(bead);
const parent = typeof shown.parent === "string" ? shown.parent : "";

if (verdict !== "ready") {
  print(verdict, `check found ${bead} ${verdict}, so no slice ran`, parent);
} else if (shown.status !== "closed" && epic !== "" && parent === "") {
  print("held", `the seam gate took ${bead} out of its epic`, parent);
} else if (shown.status !== "closed" && String(shown.assignee ?? "") === "") {
  print("not_merged", `${bead} is still ${shown.status} and unclaimed: its seam gate held it back, or its slice was released`, parent);
} else if (shown.status !== "closed") {
  print("not_merged", `${bead} is still ${shown.status}, claimed by ${shown.assignee}, after its slice`, parent);
} else if (parent === "") {
  print("merged", `${bead} merged; it has no parent, so it frees no sibling`, parent);
} else {
  const siblings = children(parent, true);
  const statusOf = new Map(siblings.map((row) => [String(row.id), String(row.status)]));
  // A blocker outside the epic is not in the list, so its status is read
  // from bd, once each.
  const outside = new Map<string, string>();
  const closed = (id: string): boolean => {
    const known = statusOf.get(id);
    if (known !== undefined) return known === "closed";
    if (!outside.has(id)) outside.set(id, String(show(id).status));
    return outside.get(id) === "closed";
  };
  const unblocked = siblings
    .filter((row) => row.id !== bead && row.status === "open" && String(row.assignee ?? "") === "")
    .filter((row) => {
      const blockers = (row.dependencies ?? []).filter((dep) => dep.type === "blocks").map((dep) => String(dep.depends_on_id));
      return blockers.includes(bead) && blockers.every(closed);
    })
    // bd refuses to close a bead with an open child, so a slice of one would
    // merge and then fail its close. Such a child is its own epic.
    .filter((row) => children(String(row.id), false).length === 0)
    .map((row) => String(row.id));

  const open = siblings.filter((row) => row.status !== "closed");
  let closedParent = false;
  let note = "";
  if (open.length === 0) {
    if (show(parent).status !== "closed") {
      // No --force: bd refuses a parent with an open child, the last guard if
      // a child opened since the list. A sibling's land may close it first.
      const runId = process.env.WORKFLOW_ID ?? "";
      const close = Bun.spawnSync(
        ["bd", "close", parent, "--reason", `every child closed; closed by start-slice run ${runId}`],
        { env, stderr: "pipe", stdout: "pipe" },
      );
      if (close.exitCode !== 0 && show(parent).status !== "closed") {
        refuse(`bd close ${parent} exited ${close.exitCode}: ${close.stderr.toString().trim()}`);
      }
    }
    closedParent = true;
    note = `; every child of ${parent} is closed, so ${parent} is closed`;
  }
  const freed = unblocked.length > 0 ? `, which frees ${unblocked.join(", ")}` : "";
  print("merged", `${bead} merged${freed}${note}`, parent, unblocked, closedParent);
}
