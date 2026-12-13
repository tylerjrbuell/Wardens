import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, execFileSync } from "node:child_process";
import {
  resolveLedger, resolveLedgerPath, inspectGitWorktree,
  readLedger, defaultSettings, doctor, loadTeam,
} from "../bin/warden.mjs";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/warden.mjs");

const AGENT = (name, body = "") =>
  `---\nname: ${name}\ndescription: test\ntools: Read, Edit, Write, Bash\n---\n# ${name}\n${body}`;

const TEAM_YAML = (extra = "") => `version: 1
mode: enforce
${extra}wardens:
  pay-warden:
    kind: domain
    owns:
      - services/payments/**
    run:
      - npm test
`;

const VALID_BRIEF = `\`\`\`yaml
mission-brief:
  task: fix-rounding
  end-state: "Charges round half-even; payments suite green."
  why: "Half-up rounding drifted ledgers by a cent (INC-42)."
  key-tasks:
    - Write failing test
    - Fix rounding
  authority-bounds:
    paths:
      - services/payments/**
  success-criteria:
    - "npm test -- services/payments -> 0 failures"
  attempt: 1
  retries-allowed: 1
\`\`\`
`;

const VALID_REPORT = `Summary.

upward-report:
  status: completed
  confidence: 0.9
  files-changed:
    - services/payments/charge.ts
  verification:
    - "npm test -- services/payments -> 41 pass / 0 fail"
  evidence-anchors:
    - services/payments/charge.ts:1
  escalation-required: false
`;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeProject(dir, { yaml = TEAM_YAML(), initGit = true } = {}) {
  mkdirSync(join(dir, ".agents/wardens"), { recursive: true });
  mkdirSync(join(dir, "services/payments"), { recursive: true });
  mkdirSync(join(dir, "services/auth"), { recursive: true });
  writeFileSync(join(dir, "services/payments/charge.ts"), "export const charge = 1;\n");
  writeFileSync(join(dir, "services/auth/login.ts"), "export const login = 1;\n");
  writeFileSync(join(dir, ".agents/wardens/pay-warden.md"), AGENT("pay-warden", "Anchor: `services/payments/charge.ts:1`.\n"));
  writeFileSync(join(dir, "wardens.yaml"), yaml);
  writeFileSync(join(dir, ".gitignore"), ".wardens/\n");
  if (initGit) {
    git(dir, "init", "-b", "main");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "initial");
  }
  return dir;
}

function cleanEnv(extra = {}) {
  return {
    ...process.env,
    CLAUDE_PROJECT_DIR: "",
    WARDEN_PROJECT_DIR: "",
    WARDEN_LEDGER_PATH: "",
    WARDEN_LEDGER_DIR: "",
    ...extra,
  };
}

function runCli(root, args, { input = undefined, env = {}, useRootFlag = true } = {}) {
  const argv = useRootFlag ? [BIN, ...args, "--root", root] : [BIN, ...args];
  return spawnSync("node", argv, {
    cwd: root,
    input,
    env: cleanEnv(env),
    encoding: "utf8",
  });
}

function parseJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function canon(p) {
  try { return realpathSync(p); } catch { return resolve(p); }
}

// ── Unit tests: resolution priority & fallbacks ─────────────────────────────

test("resolveLedger priority: WARDEN_LEDGER_PATH > WARDEN_LEDGER_DIR > local fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "wardens-ledger-unit-"));
  try {
    const cfg = defaultSettings();

    // Non-git directory falls back cleanly to <root>/.wardens/ledger.jsonl
    const local = resolveLedger(root, cfg, { env: {} });
    assert.equal(local.path, resolve(root, ".wardens/ledger.jsonl"));
    assert.equal(local.source, "local");
    assert.equal(local.shared, false);

    // WARDEN_LEDGER_DIR resolves to <dir>/ledger.jsonl
    const dirTarget = join(root, "shared-dir");
    const byDir = resolveLedger(root, cfg, { env: { WARDEN_LEDGER_DIR: dirTarget } });
    assert.equal(byDir.path, join(dirTarget, "ledger.jsonl"));
    assert.equal(byDir.source, "env:WARDEN_LEDGER_DIR");
    assert.equal(byDir.shared, true);

    // WARDEN_LEDGER_PATH overrides WARDEN_LEDGER_DIR
    const exactFile = join(root, "custom/exact.jsonl");
    const byPath = resolveLedger(root, cfg, {
      env: { WARDEN_LEDGER_PATH: exactFile, WARDEN_LEDGER_DIR: dirTarget },
    });
    assert.equal(byPath.path, exactFile);
    assert.equal(byPath.source, "env:WARDEN_LEDGER_PATH");
    assert.equal(byPath.shared, true);

    // Empty/whitespace WARDEN_LEDGER_PATH falls through to WARDEN_LEDGER_DIR
    const fallthrough = resolveLedger(root, cfg, {
      env: { WARDEN_LEDGER_PATH: "   ", WARDEN_LEDGER_DIR: dirTarget },
    });
    assert.equal(fallthrough.path, join(dirTarget, "ledger.jsonl"));
    assert.equal(fallthrough.source, "env:WARDEN_LEDGER_DIR");

    // Relative env overrides resolve against project root
    const relPath = resolveLedger(root, cfg, { env: { WARDEN_LEDGER_PATH: "alt/my.jsonl" } });
    assert.equal(relPath.path, join(root, "alt/my.jsonl"));
    const relDir = resolveLedger(root, cfg, { env: { WARDEN_LEDGER_DIR: "alt-dir" } });
    assert.equal(relDir.path, join(root, "alt-dir/ledger.jsonl"));

    // Absolute config.ledger is respected when no env override is set
    const absCfg = { ...cfg, ledger: join(root, "abs-config/events.jsonl") };
    const byCfg = resolveLedger(root, absCfg, { env: {} });
    assert.equal(byCfg.path, join(root, "abs-config/events.jsonl"));
    assert.equal(byCfg.source, "config");

    // Non-existent directory does not throw and falls back cleanly
    const missing = join(root, "does-not-exist");
    assert.equal(inspectGitWorktree(missing), null);
    assert.equal(resolveLedgerPath(missing, cfg, { env: {} }), resolve(missing, ".wardens/ledger.jsonl"));

    // Corrupted .git file (git rev-parse fails) falls back cleanly to local ledger
    const brokenGit = join(root, "broken-git");
    mkdirSync(brokenGit, { recursive: true });
    writeFileSync(join(brokenGit, ".git"), "gitdir: /nonexistent/path/to/gitdir\n");
    assert.equal(inspectGitWorktree(brokenGit), null);
    const brokenResolved = resolveLedger(brokenGit, cfg, { env: {} });
    assert.equal(brokenResolved.source, "local");
    assert.equal(brokenResolved.path, resolve(brokenGit, ".wardens/ledger.jsonl"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── Integration: linked git worktree survives `git worktree remove` ─────────

test("linked git worktree appends check-brief, check-diff, check-report, and hooks to main repo ledger and survives git worktree remove", () => {
  const base = mkdtempSync(join(tmpdir(), "wardens-wt-int-"));
  const mainRepo = join(base, "main-repo");
  const wtDir = join(base, "ephemeral-wt");
  try {
    makeProject(mainRepo);
    git(mainRepo, "worktree", "add", "-b", "feat/worktree-ledger", wtDir);

    const mainLedger = join(canon(mainRepo), ".wardens/ledger.jsonl");
    const wtLocalLedger = join(wtDir, ".wardens/ledger.jsonl");

    // Resolver inside main repo -> local
    const mainResolved = resolveLedger(mainRepo, loadTeam(mainRepo).settings, { env: {} });
    assert.equal(canon(dirname(mainResolved.path)), canon(join(mainRepo, ".wardens")));
    assert.equal(mainResolved.source, "local");

    // Resolver inside linked worktree -> main repo's .wardens/ledger.jsonl
    const wtResolved = resolveLedger(wtDir, loadTeam(wtDir).settings, { env: {} });
    assert.equal(canon(dirname(wtResolved.path)), canon(join(mainRepo, ".wardens")));
    assert.equal(wtResolved.source, "worktree");
    assert.equal(wtResolved.shared, true);
    assert.equal(wtResolved.worktree, "ephemeral-wt");

    // 1. check-brief in linked worktree
    const briefRes = runCli(wtDir, ["check-brief", "-", "--warden", "pay-warden", "--session", "wt-sess-1"], {
      input: VALID_BRIEF,
    });
    assert.equal(briefRes.status, 0, briefRes.stdout + briefRes.stderr);

    // 2. check-diff (clean edit inside authority, then violation outside authority) in linked worktree
    writeFileSync(join(wtDir, "services/payments/charge.ts"), "export const charge = 2;\n");
    const cleanDiff = runCli(wtDir, ["check-diff", "--warden", "pay-warden", "--session", "wt-sess-1"]);
    assert.equal(cleanDiff.status, 0, cleanDiff.stdout + cleanDiff.stderr);

    writeFileSync(join(wtDir, "services/auth/login.ts"), "export const login = 2;\n");
    const badDiff = runCli(wtDir, ["check-diff", "--warden", "pay-warden", "--session", "wt-sess-1"]);
    assert.equal(badDiff.status, 1);

    // 3. check-report in linked worktree
    const reportRes = runCli(wtDir, ["check-report", "-", "--warden", "pay-warden", "--session", "wt-sess-1"], {
      input: VALID_REPORT,
    });
    assert.equal(reportRes.status, 0, reportRes.stdout + reportRes.stderr);

    // 4. hooks (Claude pre-tool + Antigravity subagent-stop) in linked worktree
    const hookPre = runCli(wtDir, ["hook", "pre-tool", "--harness", "claude"], {
      useRootFlag: false,
      env: { CLAUDE_PROJECT_DIR: wtDir },
      input: JSON.stringify({
        session_id: "wt-hook-1",
        agent_type: "pay-warden",
        tool_name: "Edit",
        tool_input: { file_path: join(wtDir, "services/auth/login.ts") },
      }),
    });
    assert.equal(hookPre.status, 0, hookPre.stderr);
    assert.equal(JSON.parse(hookPre.stdout).hookSpecificOutput.permissionDecision, "deny");

    const hookAgStop = runCli(wtDir, ["hook", "subagent-stop", "--harness", "antigravity"], {
      useRootFlag: false,
      input: JSON.stringify({
        conversationId: "wt-hook-2",
        workspacePaths: [wtDir],
        agentType: "pay-warden",
        lastAssistantMessage: VALID_REPORT,
      }),
    });
    assert.equal(hookAgStop.status, 0, hookAgStop.stderr);
    assert.deepEqual(JSON.parse(hookAgStop.stdout), { decision: "allow" });

    // No local ledger was created inside the ephemeral worktree
    assert.equal(existsSync(wtLocalLedger), false, "ephemeral worktree should not create a local ledger");
    assert.equal(existsSync(mainLedger), true, "main repo should hold the shared ledger");

    // Verify all events landed in main repo ledger with worktree + branch metadata
    const events = parseJsonl(mainLedger);
    assert.deepEqual(
      events.map((e) => e.event),
      ["dispatch", "diff-check", "deny", "report", "deny", "report"],
    );
    for (const e of events) {
      assert.equal(e.branch, "feat/worktree-ledger");
      assert.equal(e.worktree, "ephemeral-wt");
    }

    // warden stats & warden team return identical metrics from both worktree and main repo
    const wtStats = JSON.parse(runCli(wtDir, ["stats", "--json"]).stdout);
    const mainStats = JSON.parse(runCli(mainRepo, ["stats", "--json"]).stdout);
    assert.deepEqual(wtStats, mainStats);
    const payStats = mainStats.find((s) => s.warden === "pay-warden");
    assert.equal(payStats.dispatches, 1);
    assert.equal(payStats.firstAttemptRate, 1);
    assert.equal(payStats.guardDenials, 2);
    assert.equal(payStats.reports.completed, 2);

    const wtTeam = JSON.parse(runCli(wtDir, ["team", "--json"]).stdout);
    const mainTeam = JSON.parse(runCli(mainRepo, ["team", "--json"]).stdout);
    assert.equal(wtTeam.ledgerSource, "worktree");
    assert.equal(mainTeam.ledgerSource, "local");
    assert.equal(canon(wtTeam.ledger), canon(mainTeam.ledger));
    assert.equal(wtTeam.wardens.find((w) => w.name === "pay-warden").missions, 1);
    assert.equal(mainTeam.wardens.find((w) => w.name === "pay-warden").missions, 1);

    // warden doctor --strict passes inside linked worktree and documents shared ledger
    const docStrict = runCli(wtDir, ["doctor", "--strict"]);
    assert.equal(docStrict.status, 0, docStrict.stdout + docStrict.stderr);
    assert.match(docStrict.stdout, /shared via main repo/);

    const docVerbose = runCli(wtDir, ["doctor", "--verbose"]);
    assert.match(docVerbose.stdout, /linked worktree \(ephemeral-wt\) sharing main repo ledger/);
    assert.match(docVerbose.stdout, /WARDEN_LEDGER_PATH or WARDEN_LEDGER_DIR/);

    // Delete the ephemeral worktree!
    git(mainRepo, "worktree", "remove", "--force", wtDir);
    assert.equal(existsSync(wtDir), false, "worktree directory should be removed");

    // Ledger and stats in main repo survive intact after worktree deletion!
    assert.equal(existsSync(mainLedger), true);
    const postDeleteStats = JSON.parse(runCli(mainRepo, ["stats", "--json"]).stdout);
    assert.deepEqual(postDeleteStats, mainStats);

    const postDeleteTeam = JSON.parse(runCli(mainRepo, ["team", "--json"]).stdout);
    assert.equal(postDeleteTeam.wardens.find((w) => w.name === "pay-warden").missions, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── Multiple ephemeral worktrees aggregate into the same main ledger ────────

test("multiple ephemeral worktrees aggregate telemetry into the same main repo ledger", () => {
  const base = mkdtempSync(join(tmpdir(), "wardens-wt-multi-"));
  const mainRepo = join(base, "main-repo");
  const wtA = join(base, "wt-alpha");
  const wtB = join(base, "wt-beta");
  try {
    makeProject(mainRepo, { yaml: TEAM_YAML("ledger: .wardens/team-events.jsonl\n") });
    git(mainRepo, "worktree", "add", "-b", "feat/alpha", wtA);
    git(mainRepo, "worktree", "add", "-b", "feat/beta", wtB);

    assert.equal(runCli(wtA, ["check-brief", "-", "--warden", "pay-warden", "--session", "s-a"], { input: VALID_BRIEF }).status, 0);
    assert.equal(runCli(wtA, ["check-report", "-", "--warden", "pay-warden", "--session", "s-a"], { input: VALID_REPORT }).status, 0);
    assert.equal(runCli(wtB, ["check-brief", "-", "--warden", "pay-warden", "--session", "s-b"], { input: VALID_BRIEF }).status, 0);
    assert.equal(runCli(wtB, ["check-report", "-", "--warden", "pay-warden", "--session", "s-b"], { input: VALID_REPORT }).status, 0);

    git(mainRepo, "worktree", "remove", "--force", wtA);
    git(mainRepo, "worktree", "remove", "--force", wtB);

    const customMainLedger = join(mainRepo, ".wardens/team-events.jsonl");
    const events = parseJsonl(customMainLedger);
    assert.equal(events.length, 4);
    assert.deepEqual(events.map((e) => e.worktree), ["wt-alpha", "wt-alpha", "wt-beta", "wt-beta"]);
    assert.deepEqual(events.map((e) => e.branch), ["feat/alpha", "feat/alpha", "feat/beta", "feat/beta"]);

    const stats = JSON.parse(runCli(mainRepo, ["stats", "--json"]).stdout);
    const pay = stats.find((s) => s.warden === "pay-warden");
    assert.equal(pay.dispatches, 2);
    assert.equal(pay.firstAttemptRate, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── Bare repo + linked worktree falls back cleanly ──────────────────────────

test("linked worktree of a bare repo falls back to local ledger and supports WARDEN_LEDGER_DIR override", () => {
  const base = mkdtempSync(join(tmpdir(), "wardens-wt-bare-"));
  const seed = join(base, "seed");
  const bare = join(base, "repo.git");
  const bareWt = join(base, "wt-from-bare");
  const sharedDir = join(base, "shared-ledger-dir");
  try {
    makeProject(seed);
    git(base, "init", "--bare", bare);
    git(seed, "push", bare, "main");
    git(bare, "worktree", "add", bareWt, "main");

    // Must NOT write into <dirname(bare)>/.wardens/ledger.jsonl (i.e. base/.wardens)
    const resolved = resolveLedger(bareWt, loadTeam(bareWt).settings, { env: {} });
    assert.equal(resolved.source, "local");
    assert.equal(canon(dirname(resolved.path)), canon(join(bareWt, ".wardens")));
    assert.equal(resolved.isMainBare, true);

    assert.equal(runCli(bareWt, ["check-brief", "-", "--warden", "pay-warden"], { input: VALID_BRIEF }).status, 0);
    assert.equal(existsSync(join(base, ".wardens/ledger.jsonl")), false, "must not pollute parent of bare repo");
    assert.equal(existsSync(join(bareWt, ".wardens/ledger.jsonl")), true, "falls back to local worktree ledger");

    // doctor --strict passes and --verbose explains bare-repo fallback
    const docVerbose = runCli(bareWt, ["doctor", "--strict", "--verbose"]);
    assert.equal(docVerbose.status, 0, docVerbose.stdout + docVerbose.stderr);
    assert.match(docVerbose.stdout, /linked worktree of a bare repo/);
    assert.match(docVerbose.stdout, /WARDEN_LEDGER_PATH or WARDEN_LEDGER_DIR/);

    // Explicit WARDEN_LEDGER_DIR lets bare-repo worktrees share a ledger cleanly
    assert.equal(
      runCli(bareWt, ["check-brief", "-", "--warden", "pay-warden"], {
        input: VALID_BRIEF,
        env: { WARDEN_LEDGER_DIR: sharedDir },
      }).status,
      0,
    );
    assert.equal(parseJsonl(join(sharedDir, "ledger.jsonl")).length, 1);
    const dirStats = JSON.parse(runCli(bareWt, ["stats", "--json"], { env: { WARDEN_LEDGER_DIR: sharedDir } }).stdout);
    assert.equal(dirStats.find((s) => s.warden === "pay-warden").dispatches, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── Env overrides across all commands (including check-diff exclusion) ──────

test("WARDEN_LEDGER_PATH and WARDEN_LEDGER_DIR override worktree resolution consistently across all commands", () => {
  const base = mkdtempSync(join(tmpdir(), "wardens-wt-env-"));
  const mainRepo = join(base, "main-repo");
  const wtDir = join(base, "wt-env");
  const overrideDir = join(base, "env-dir");
  const overridePath = join(wtDir, "custom-local-ledger.jsonl"); // intentionally inside wtDir to test check-diff exclusion
  try {
    makeProject(mainRepo);
    git(mainRepo, "worktree", "add", "-b", "feat/env-override", wtDir);

    // When both WARDEN_LEDGER_PATH and WARDEN_LEDGER_DIR are set, WARDEN_LEDGER_PATH wins
    const bothEnv = { WARDEN_LEDGER_PATH: overridePath, WARDEN_LEDGER_DIR: overrideDir };
    assert.equal(runCli(wtDir, ["check-brief", "-", "--warden", "pay-warden"], { input: VALID_BRIEF, env: bothEnv }).status, 0);
    // Running check-diff after writing overridePath inside wtDir must NOT flag overridePath as an out-of-authority untracked file
    const diffRes = runCli(wtDir, ["check-diff", "--warden", "pay-warden"], { env: bothEnv });
    assert.equal(diffRes.status, 0, diffRes.stdout + diffRes.stderr);
    assert.equal(runCli(wtDir, ["check-report", "-", "--warden", "pay-warden"], { input: VALID_REPORT, env: bothEnv }).status, 0);

    assert.equal(existsSync(overridePath), true);
    assert.equal(existsSync(join(overrideDir, "ledger.jsonl")), false);
    assert.equal(existsSync(join(mainRepo, ".wardens/ledger.jsonl")), false);
    assert.equal(parseJsonl(overridePath).length, 3);

    const stats = JSON.parse(runCli(wtDir, ["stats", "--json"], { env: bothEnv }).stdout);
    assert.equal(stats.find((s) => s.warden === "pay-warden").dispatches, 1);

    const team = JSON.parse(runCli(wtDir, ["team", "--json"], { env: bothEnv }).stdout);
    assert.equal(team.ledgerSource, "env:WARDEN_LEDGER_PATH");
    assert.equal(team.ledger, overridePath);
    assert.equal(team.wardens.find((w) => w.name === "pay-warden").missions, 1);

    const doc = runCli(wtDir, ["doctor", "--strict", "--verbose"], { env: bothEnv });
    assert.equal(doc.status, 0, doc.stdout + doc.stderr);
    assert.match(doc.stdout, /WARDEN_LEDGER_PATH/);

    // Now test WARDEN_LEDGER_DIR alone (without WARDEN_LEDGER_PATH)
    const dirEnv = { WARDEN_LEDGER_DIR: overrideDir };
    assert.equal(runCli(wtDir, ["check-brief", "-", "--warden", "pay-warden"], { input: VALID_BRIEF, env: dirEnv }).status, 0);
    assert.equal(parseJsonl(join(overrideDir, "ledger.jsonl")).length, 1);
    const docDir = runCli(wtDir, ["doctor", "--strict"], { env: dirEnv });
    assert.equal(docDir.status, 0);
    assert.match(docDir.stdout, /WARDEN_LEDGER_DIR/);

    // Direct readLedger helper respects env override option too
    assert.equal(readLedger(wtDir, loadTeam(wtDir).settings, { env: dirEnv }).length, 1);
    assert.equal(doctor(wtDir).findings.filter((f) => f.level === "error").length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
