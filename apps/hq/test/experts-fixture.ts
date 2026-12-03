// A small hand-made Expert, in the on-disk format of docs/experts-plan.md section 1, for the Experts tests.
import fs from "node:fs";
import path from "node:path";

export const SOUL = `# Robo Expert

Who I am: a robotics specialist built on a small corpus of manuals.

## When to use me
- Questions about robot arm kinematics and joint limits.
- Servo tuning and PID loops.

## When to say I don't know
Anything outside the corpus and the web.
`;

const w = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

/** Writes Expert `id` under `dir` and returns its folder. */
export function makeExpert(dir: string, id = "robo", soul = SOUL): string {
  const root = path.join(dir, id);
  w(root, "soul.md", soul);
  w(
    root,
    "catalog.json",
    JSON.stringify(
      [
        { id: "arm-manual", title: "Arm Manual", type: "pdf", origin: "file:///manuals/arm.pdf", sha256: "a".repeat(64), size: 1000, date: "2021-03-01", summary: "How the arm moves.", topics: ["kinematics", "joints"], notes: ["joint-limits"] },
        { id: "servo-guide", title: "Servo Guide", type: "md", origin: "file:///guides/servo.md", sha256: "b".repeat(64), size: 500, date: "2023-06-01", summary: "Tuning servos with PID.", topics: ["servo", "pid"], citedBy: ["pid-tuning"] },
        { sid: "lonely", title: "Uncited Notes", type: "html", origin: "https://example.com/x", sha256: "c".repeat(64), date: "2024-01-01", summary: "Gearbox backlash measurements.", topics: "gearbox, backlash" },
      ],
      null,
      2,
    ),
  );
  w(
    root,
    "sources/arm-manual/text.md",
    `<a id="p1"></a>
# Arm Manual

The arm has six revolute joints.

<a id="p2"></a>
## Joint limits

Joint 2 is limited to plus or minus 120 degrees. Exceeding the joint limit trips the controller.

<a id="p3"></a>
## Inverse kinematics

The solver uses damped least squares for inverse kinematics near singularities.
`,
  );
  w(root, "sources/arm-manual/meta.json", JSON.stringify({ id: "arm-manual", title: "Arm Manual", type: "pdf", sha256: "a".repeat(64), original: "arm.pdf", pages: 3 }));
  w(root, "sources/arm-manual/arm.pdf", "%PDF-fake");
  w(
    root,
    "sources/servo-guide/text.md",
    `# Servo Guide {#guide}

[00:01:10] Start with the proportional gain alone.

## PID tuning

Raise Kp until the servo oscillates, then halve it. Add Kd to damp overshoot.
<!-- page 4 -->
The integral term removes steady-state error.
`,
  );
  w(root, "sources/servo-guide/meta.json", JSON.stringify({ title: "Servo Guide", type: "md" }));
  w(root, "sources/lonely/text.md", `<!-- anchor: backlash -->\nGearbox backlash was measured at 0.3 degrees.\n`);
  w(root, "sources/lonely/meta.json", "{}");
  w(
    root,
    "memory/index.md",
    `# Robo memory map

## Arm
- [[joint-limits]] Joint limits: each joint has a hard limit.

## Servos
- [[pid-tuning]] PID tuning: tune Kp first.
`,
  );
  w(root, "memory/themes/servos.md", `# Servos\n- pid-tuning: tune Kp first, then Kd.\n`);
  w(
    root,
    "memory/joint-limits.md",
    `---
id: joint-limits
title: Joint limits
summary: "Each joint has a hard limit; joint 2 is ±120°."
tags: [kinematics, safety]
links:
  - pid-tuning
sources:
  - sid: arm-manual
    anchor: p2
    quote: "Joint 2 is limited to plus or minus 120 degrees."
confidence: 0.9
compiled-at: 2026-11-07
---
Joint 2 is limited to ±120 degrees; going past a limit trips the controller.
`,
  );
  w(
    root,
    "memory/pid-tuning.md",
    `---
id: pid-tuning
title: PID tuning
summary: Tune Kp first, then Kd, then Ki.
tags: servo
links: "[[joint-limits]]"
sources:
  - sid: servo-guide
    anchor: pid-tuning
    quote: Raise Kp until the servo oscillates, then halve it.
pinned: true
---
Raise Kp until it oscillates, halve it, then add Kd to damp overshoot and Ki for steady-state error.
`,
  );
  w(root, "skills/tune-servo.md", `---\nname: tune-servo\nsummary: Tune a hobby servo's PID loop.\n---\n# Tune a servo\n1. Set Ki and Kd to zero.\n`);
  return root;
}

/** A bigger made-up corpus for timing: `n` sources of `paras` paragraphs each. */
export function makeCorpus(dir: string, id: string, n: number, paras: number): string {
  const root = makeExpert(dir, id);
  const vocab = "actuator torque encoder joint servo gearbox payload trajectory planner gripper sensor lidar odometry kalman filter pose controller damping inertia friction".split(" ");
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let s = 0; s < n; s++) {
    const lines: string[] = [`# Document ${s}`];
    for (let p = 0; p < paras; p++) {
      if (p % 5 === 0) lines.push(`<a id="p${p / 5 + 1}"></a>`, `## Section ${p / 5 + 1}`);
      lines.push(Array.from({ length: 90 }, () => vocab[Math.floor(rnd() * vocab.length)]).join(" ") + ".", "");
    }
    w(root, `sources/doc-${s}/text.md`, lines.join("\n"));
    w(root, `sources/doc-${s}/meta.json`, JSON.stringify({ title: `Document ${s}`, sha256: String(s).padStart(64, "0") }));
  }
  return root;
}
