// Settles this slice's own seam gate, when it planned one. Prints {beads,
// dispatch}: dispatch is true when the bead goes on to be claimed and built.
//
// With plan false the gate was skipped, so the bead is dispatched as it is:
// its caller settled its seams already. With plan true this is
// implement-in-waves's settling for a wave of one, run as is: it appends the
// approved seams and scenarios to the bead's notes, or takes the bead out of
// its epic, and refuses a proposal nobody approved. A bead the engineer
// dropped or took out of the epic is not dispatched, and stays open and
// unclaimed for a later start.
//
// Reads INPUTS_* directly so `bun test` can run it with a stub `bd` on PATH.

import { resolve } from "node:path";

function refuse(reason: string): never {
  console.error(`implement-slice apply-seams: ${reason}`);
  process.exit(1);
}

const bead = process.env.INPUTS_BEAD ?? "";
const plan = process.env.INPUTS_PLAN ?? "";
if (bead === "") refuse("bead is empty");
if (plan !== "true" && plan !== "false") refuse(`plan must be true or false, not ${plan}`);

if (plan === "false") {
  console.log(JSON.stringify({ beads: [bead], dispatch: true }));
  process.exit(0);
}

const settle = Bun.spawnSync(
  [process.execPath, resolve(import.meta.dir, "../../implement-in-waves/scripts/apply-seams.ts")],
  { env: { ...process.env, SEAMS_WORKFLOW: "implement-slice" }, stdout: "pipe", stderr: "inherit" },
);
if (settle.exitCode !== 0) process.exit(settle.exitCode ?? 1);
let beads: unknown;
try {
  beads = (JSON.parse(settle.stdout.toString()) as { beads?: unknown }).beads;
} catch {
  refuse(`the settling printed something other than JSON: ${settle.stdout.toString().trim()}`);
}
if (!Array.isArray(beads)) refuse("the settling printed no beads list");
console.log(JSON.stringify({ beads, dispatch: beads.includes(bead) }));
