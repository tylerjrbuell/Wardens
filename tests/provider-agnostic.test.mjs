import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, execFileSync } from "node:child_process";
import {
  resolveConfigPath, loadTeam, doctor, initTeam, addWarden,
  checkBrief, checkDiff, checkReport,
  normalizeHookEvent, evaluatePolicy, formatHookResponse, handleHook,
  CONFIG_PATHS, DEFAULT_AGENT_DIRS, HARNESSES,
} from "../bin/warden.mjs";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/warden.mjs");

const AGENT = (name, body = "") => `---\nname: ${name}\ndescription: test\ntools: Read, Edit, Write, Bash\n---\n# ${name}\n${body}`;

const TEAM_YAML = (mode = "enforce", extra = "") => `version: 1
mode: ${mode}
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

const WIDENING_BRIEF = `\`\`\`yaml
mission-brief:
  task: fix-everything
  end-state: "Everything fixed."
  why: "Need broad edit."
  authority-bounds:
    paths:
      - services/**
  success-criteria:
    - "npm test -> 0 failures"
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

const UNVERIFIED_REPORT = `Summary.

upward-report:
  status: completed
  confidence: 0.85
  evidence-anchors:
    - services/payments/charge.ts:1
  escalation-required: false
`;

function makeRepo({ configPath = "wardens.yaml", yaml = TEAM_YAML(), primerDir = ".agents/wardens", git = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wardens-pa-"));
  mkdirSync(join(root, "services/payments"), { recursive: true });
  mkdirSync(join(root, "services/auth"), { recursive: true });
  writeFileSync(join(root, "services/payments/charge.ts"), "export const charge = 1;\n");
  writeFileSync(join(root, "services/auth/login.ts"), "export const login = 1;\n");
  if (primerDir) {
    mkdirSync(join(root, primerDir), { recursive: true });
    writeFileSync(join(root, primerDir, "pay-warden.md"), AGENT("pay-warden", "Anchor: `services/payments/charge.ts:1`.\n"));
  }
  if (configPath && yaml != null) {
    mkdirSync(dirname(join(root, configPath)), { recursive: true });
    writeFileSync(join(root, configPath), yaml);
  }
  if (git) {
    const g = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    g("init", "-b", "main");
    g("config", "user.name", "Test");
    g("config", "user.email", "test@example.com");
    g("add", ".");
    g("commit", "-m", "initial");
  }
  return root;
}

const cli = (root, args, { input = undefined, env = {} } = {}) =>
  spawnSync("node", [BIN, ...args, "--root", root], {
    input,
    env: { ...process.env, CLAUDE_PROJECT_DIR: "", WARDEN_PROJECT_DIR: "", ...env },
    encoding: "utf8",
  });

const ledger = (root) =>
  existsSync(join(root, ".wardens/ledger.jsonl"))
    ? readFileSync(join(root, ".wardens/ledger.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

// ── Layer 1: Neutral config and primer resolution ───────────────────────────

test("config resolves in priority order: wardens.yaml -> .agents/wardens.yaml -> .claude/wardens.yaml", () => {
  assert.deepEqual(CONFIG_PATHS, ["wardens.yaml", ".agents/wardens.yaml", ".claude/wardens.yaml"]);
  assert.deepEqual(DEFAULT_AGENT_DIRS, [".agents/wardens", ".claude/agents"]);

  const root = makeRepo({ configPath: ".claude/wardens.yaml", yaml: TEAM_YAML("warn"), primerDir: ".claude/agents" });
  assert.equal(resolveConfigPath(root).path, ".claude/wardens.yaml");
  assert.equal(loadTeam(root).settings.mode, "warn");

  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(join(root, ".agents/wardens.yaml"), TEAM_YAML("enforce"));
  const mid = loadTeam(root);
  assert.equal(mid.configPath, ".agents/wardens.yaml");
  assert.equal(mid.settings.mode, "enforce");
  assert.deepEqual(mid.shadowedConfigs, [".claude/wardens.yaml"]);

  writeFileSync(join(root, "wardens.yaml"), TEAM_YAML("warn"));
  const top = loadTeam(root);
  assert.equal(top.configPath, "wardens.yaml");
  assert.equal(top.settings.mode, "warn");
  assert.deepEqual(top.shadowedConfigs, [".agents/wardens.yaml", ".claude/wardens.yaml"]);
});

test("primers resolve in priority order: .agents/wardens/<name>.md -> .claude/agents/<name>.md", () => {
  const root = makeRepo({ configPath: "wardens.yaml", primerDir: ".claude/agents" });
  assert.ok(loadTeam(root).wardens.get("pay-warden").agent.file.endsWith(".claude/agents/pay-warden.md"));

  mkdirSync(join(root, ".agents/wardens"), { recursive: true });
  writeFileSync(join(root, ".agents/wardens/pay-warden.md"), AGENT("pay-warden", "Neutral primer.\n"));
  const team = loadTeam(root);
  assert.ok(team.wardens.get("pay-warden").agent.file.endsWith(".agents/wardens/pay-warden.md"));
  assert.match(team.wardens.get("pay-warden").agent.body, /Neutral primer/);
});

test("warden team and warden doctor clearly report resolved config, primers, and shadowed configs", () => {
  const root = makeRepo({ configPath: ".agents/wardens.yaml", primerDir: ".agents/wardens" });
  mkdirSync(join(root, ".claude"), { recursive: true });
  writeFileSync(join(root, ".claude/wardens.yaml"), TEAM_YAML("warn"));

  const teamText = cli(root, ["team"]);
  assert.equal(teamText.status, 0);
  assert.match(teamText.stdout, /\.agents\/wardens\.yaml/);
  assert.match(teamText.stdout, /primers: \.agents\/wardens, \.claude\/agents/);
  assert.match(teamText.stdout, /\.agents\/wardens\/pay-warden\.md/);
  assert.match(teamText.stdout, /shadowed configs: \.claude\/wardens\.yaml/);

  const teamJson = JSON.parse(cli(root, ["team", "--json"]).stdout);
  assert.equal(teamJson.config, ".agents/wardens.yaml");
  assert.deepEqual(teamJson.agentDirs, [".agents/wardens", ".claude/agents"]);
  assert.deepEqual(teamJson.shadowedConfigs, [".claude/wardens.yaml"]);

  const docStrict = cli(root, ["doctor", "--strict"]);
  assert.equal(docStrict.status, 0, docStrict.stdout);
  assert.match(docStrict.stdout, /config: \.agents\/wardens\.yaml · primers: \.agents\/wardens, \.claude\/agents/);

  const docVerbose = cli(root, ["doctor", "--verbose"]);
  assert.match(docVerbose.stdout, /shadowing \.claude\/wardens\.yaml/);
});

test("warden init --harness supports claude (default), antigravity, and generic", () => {
  const claudeRoot = mkdtempSync(join(tmpdir(), "wardens-init-claude-"));
  const rClaude = cli(claudeRoot, ["init"]);
  assert.equal(rClaude.status, 0, rClaude.stderr);
  assert.ok(existsSync(join(claudeRoot, ".claude/wardens.yaml")));
  assert.equal(cli(claudeRoot, ["new", "api-warden", "--owns", "api/**"]).status, 0);
  assert.ok(existsSync(join(claudeRoot, ".claude/agents/api-warden.md")));

  const agRoot = mkdtempSync(join(tmpdir(), "wardens-init-ag-"));
  const rAg = cli(agRoot, ["init", "--harness", "antigravity", "--mode", "enforce"]);
  assert.equal(rAg.status, 0, rAg.stderr);
  assert.ok(existsSync(join(agRoot, ".agents/wardens.yaml")));
  assert.ok(existsSync(join(agRoot, ".agents/hooks.json")));
  const hooks = JSON.parse(readFileSync(join(agRoot, ".agents/hooks.json"), "utf8"));
  assert.match(hooks.wardens.PreToolUse[0].matcher, /edit_file/);
  assert.match(hooks.wardens.PreToolUse[0].hooks[0].command, /--harness antigravity/);
  assert.match(hooks.wardens.Stop[0].command, /--harness antigravity/);
  assert.equal(cli(agRoot, ["new", "api-warden", "--owns", "api/**"]).status, 0);
  assert.ok(existsSync(join(agRoot, ".agents/wardens/api-warden.md")));
  assert.equal(loadTeam(agRoot).settings.mode, "enforce");

  const genRoot = mkdtempSync(join(tmpdir(), "wardens-init-gen-"));
  const rGen = cli(genRoot, ["init", "--harness", "generic"]);
  assert.equal(rGen.status, 0, rGen.stderr);
  assert.ok(existsSync(join(genRoot, "wardens.yaml")));
  assert.ok(!existsSync(join(genRoot, ".agents/hooks.json")));
  assert.equal(cli(genRoot, ["new", "api-warden", "--owns", "api/**"]).status, 0);
  assert.ok(existsSync(join(genRoot, ".agents/wardens/api-warden.md")));

  const agExisting = mkdtempSync(join(tmpdir(), "wardens-init-ag-existing-"));
  mkdirSync(join(agExisting, ".agents"), { recursive: true });
  writeFileSync(join(agExisting, ".agents/hooks.json"), '{"custom":true}\n');
  const initExisting = initTeam(agExisting, { harness: "antigravity" });
  assert.equal(initExisting.createdHooks, false);
  assert.equal(readFileSync(join(agExisting, ".agents/hooks.json"), "utf8"), '{"custom":true}\n');

  const badRoot = mkdtempSync(join(tmpdir(), "wardens-init-bad-"));
  assert.equal(cli(badRoot, ["init", "--harness", "unknown"]).status, 1);
  assert.throws(() => initTeam(badRoot, { harness: "unknown" }), /--harness must be/);
});

// ── Layer 1: Standalone CLI gates ───────────────────────────────────────────

test("warden check-brief validates file and stdin, checks authority bounds, and records to ledger", () => {
  const root = makeRepo();
  const briefPath = join(root, "brief.md");
  writeFileSync(briefPath, VALID_BRIEF);

  const okFile = cli(root, ["check-brief", briefPath, "--warden", "pay-warden"]);
  assert.equal(okFile.status, 0, okFile.stdout + okFile.stderr);
  assert.match(okFile.stdout, /✓ valid brief \(pay-warden\)/);

  const badStdin = cli(root, ["check-brief", "-", "--warden", "pay-warden"], { input: WIDENING_BRIEF });
  assert.equal(badStdin.status, 1);
  assert.match(badStdin.stdout, /widens pay-warden/);

  const okJson = cli(root, ["check-brief", "-", "--warden", "pay-warden", "--json"], { input: VALID_BRIEF });
  assert.equal(okJson.status, 0);
  assert.equal(JSON.parse(okJson.stdout).ok, true);

  assert.equal(cli(root, ["check-brief"]).status, 2);
  assert.equal(cli(root, ["check-brief", "missing.md"]).status, 2);
  assert.equal(cli(root, ["check-brief", briefPath, "--warden", "no-such-warden"]).status, 2);

  const events = ledger(root);
  assert.deepEqual(events.map((e) => [e.event, e.warden, e.source]), [
    ["dispatch", "pay-warden", "cli"],
    ["dispatch-rejected", "pay-warden", "cli"],
    ["dispatch", "pay-warden", "cli"],
  ]);
});

test("warden check-diff enforces owns globs on working tree, untracked files, --staged, --base, and warn mode", () => {
  const root = makeRepo({ git: true });

  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  // Clean repo -> ok
  assert.equal(cli(root, ["check-diff", "--warden", "pay-warden"]).status, 0);

  // In-authority edit -> ok
  writeFileSync(join(root, "services/payments/charge.ts"), "export const charge = 2;\n");
  const okEdit = cli(root, ["check-diff", "--warden", "pay-warden"]);
  assert.equal(okEdit.status, 0, okEdit.stdout + okEdit.stderr);
  assert.match(okEdit.stdout, /1 file\(s\) checked/);

  // Out-of-authority tracked edit -> exit 1 in enforce mode and logged as deny
  writeFileSync(join(root, "services/auth/login.ts"), "export const login = 2;\n");
  const badEdit = cli(root, ["check-diff", "--warden", "pay-warden"]);
  assert.equal(badEdit.status, 1);
  assert.match(badEdit.stdout, /services\/auth\/login\.ts is outside pay-warden edit authority/);

  // --staged only checks staged changes (in-authority staged passes even with unstaged auth edit)
  git("add", "services/payments/charge.ts");
  const stagedOk = cli(root, ["check-diff", "--warden", "pay-warden", "--staged"]);
  assert.equal(stagedOk.status, 0, stagedOk.stdout);

  // Staging the out-of-authority edit causes --staged to fail
  git("add", "services/auth/login.ts");
  const stagedBad = cli(root, ["check-diff", "--warden", "pay-warden", "--staged", "--json"]);
  assert.equal(stagedBad.status, 1);
  const parsed = JSON.parse(stagedBad.stdout);
  assert.deepEqual(parsed.violations, ["services/auth/login.ts"]);
  assert.equal(parsed.enforced, true);

  // Untracked file outside authority is caught (while .wardens/ledger.jsonl is not)
  git("reset", "--hard", "HEAD");
  writeFileSync(join(root, "services/auth/new-file.ts"), "export const x = 1;\n");
  const untrackedBad = cli(root, ["check-diff", "--warden", "pay-warden"]);
  assert.equal(untrackedBad.status, 1);
  assert.match(untrackedBad.stdout, /services\/auth\/new-file\.ts/);

  // --base <ref>: committed branch changes vs main, ignoring unrelated commits on main after branch point
  git("clean", "-fd");
  git("checkout", "-b", "feature");
  writeFileSync(join(root, "services/payments/charge.ts"), "export const charge = 3;\n");
  git("add", "services/payments/charge.ts");
  git("commit", "-m", "payments change");
  // Advance main with an unrelated auth commit
  git("checkout", "main");
  writeFileSync(join(root, "services/auth/login.ts"), "export const login = 99;\n");
  git("add", "services/auth/login.ts");
  git("commit", "-m", "main auth change");
  git("checkout", "feature");
  // Feature branch only touched payments -> passes --base main
  const baseOk = cli(root, ["check-diff", "--warden", "pay-warden", "--base", "main"]);
  assert.equal(baseOk.status, 0, baseOk.stdout + baseOk.stderr);

  // Now commit an auth change on feature branch -> fails --base main
  writeFileSync(join(root, "services/auth/branch-leak.ts"), "export const leak = 1;\n");
  git("add", "services/auth/branch-leak.ts");
  git("commit", "-m", "leak");
  const baseBad = cli(root, ["check-diff", "--warden", "pay-warden", "--base", "main"]);
  assert.equal(baseBad.status, 1);
  assert.match(baseBad.stdout, /services\/auth\/branch-leak\.ts/);

  // Warn mode: logs deny with enforced: false and exits 0
  const warnRoot = makeRepo({ yaml: TEAM_YAML("warn"), git: true });
  writeFileSync(join(warnRoot, "services/auth/login.ts"), "export const login = 2;\n");
  const warnRes = cli(warnRoot, ["check-diff", "--warden", "pay-warden"]);
  assert.equal(warnRes.status, 0, warnRes.stdout + warnRes.stderr);
  assert.match(warnRes.stdout, /warn mode/);
  const warnEv = ledger(warnRoot).at(-1);
  assert.equal(warnEv.event, "deny");
  assert.equal(warnEv.enforced, false);

  // Unborn git repo (no commits yet) still checks staged/untracked files cleanly
  const unborn = makeRepo({ git: false });
  execFileSync("git", ["init", "-b", "main"], { cwd: unborn, stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["add", "services/payments/charge.ts"], { cwd: unborn, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(cli(unborn, ["check-diff", "--warden", "pay-warden", "--staged"]).status, 0);
  execFileSync("git", ["add", "services/auth/login.ts"], { cwd: unborn, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(cli(unborn, ["check-diff", "--warden", "pay-warden", "--staged"]).status, 1);

  // Usage / error exits
  assert.equal(cli(root, ["check-diff"]).status, 2);
  assert.equal(cli(root, ["check-diff", "--warden", "pay-warden", "--base", "does-not-exist"]).status, 2);
  const nonGit = makeRepo({ git: false });
  assert.equal(cli(nonGit, ["check-diff", "--warden", "pay-warden"]).status, 2);
});

test("warden check-report validates UpwardReport including confidence-floor and feeds warden stats", () => {
  const root = makeRepo({ yaml: TEAM_YAML("enforce", "confidence-floor: 0.8\n") });
  const reportFile = join(root, "report.md");
  writeFileSync(reportFile, VALID_REPORT);

  // Record a dispatch first so stats can pair dispatch + report
  assert.equal(cli(root, ["check-brief", "-", "--warden", "pay-warden"], { input: VALID_BRIEF }).status, 0);

  const ok = cli(root, ["check-report", reportFile, "--warden", "pay-warden"]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /✓ valid report \(pay-warden\)/);

  // Confidence 0.85 >= 0.8 without verification -> fails and records malformed report
  const bad = cli(root, ["check-report", "-", "--warden", "pay-warden"], { input: UNVERIFIED_REPORT });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /confidence ≥ 0\.8 requires `verification`/);

  // Confidence 0.75 < 0.8 without verification -> passes
  const belowFloor = UNVERIFIED_REPORT.replace("confidence: 0.85", "confidence: 0.75");
  assert.equal(cli(root, ["check-report", "-", "--warden", "pay-warden"], { input: belowFloor }).status, 0);

  assert.equal(cli(root, ["check-report"]).status, 2);
  assert.equal(cli(root, ["check-report", reportFile, "--warden", "ghost"]).status, 2);

  // Stats reflects standalone CLI telemetry
  const stats = JSON.parse(cli(root, ["stats", "--json"]).stdout);
  const pay = stats.find((s) => s.warden === "pay-warden");
  assert.equal(pay.dispatches, 1);
  assert.equal(pay.firstAttemptRate, 1);
  assert.equal(pay.malformed, 1);
  assert.equal(pay.reports.completed, 2);
});

// ── Layer 2: Canonical policy core + --harness hook adapters ────────────────

test("canonical event shape and evaluatePolicy operate independently of harness", () => {
  const root = makeRepo();
  const ev = normalizeHookEvent("antigravity", "pre-tool", {
    conversationId: "conv-1",
    agentType: "pay-warden",
    toolCall: { id: "t1", name: "edit_file", args: { Path: join(root, "services/auth/login.ts") } },
  });
  assert.deepEqual(Object.keys(ev).sort(), ["action", "event", "payload", "target", "warden"]);
  assert.equal(ev.event, "pre-tool");
  assert.equal(ev.warden, "pay-warden");
  assert.equal(ev.action, "edit");
  assert.equal(ev.target.toolName, "edit_file");

  const decision = evaluatePolicy(ev, root, { harness: "antigravity" });
  assert.equal(decision.decision, "deny");
  assert.match(decision.reason, /denied-by-authority \(pay-warden\): edit_file services\/auth\/login\.ts/);
});

test("--harness claude preserves exact backward-compatible hook responses", () => {
  const root = makeRepo({ configPath: ".claude/wardens.yaml", primerDir: ".claude/agents" });

  // Explicit --harness claude on PreToolUse deny
  const denyRes = spawnSync("node", [BIN, "hook", "pre-tool", "--harness", "claude"], {
    input: JSON.stringify({ session_id: "s1", agent_type: "pay-warden", tool_name: "Edit", tool_input: { file_path: join(root, "services/auth/login.ts") } }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    encoding: "utf8",
  });
  assert.equal(denyRes.status, 0);
  const denyJson = JSON.parse(denyRes.stdout);
  assert.equal(denyJson.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(denyJson.hookSpecificOutput.permissionDecision, "deny");

  // Allow emits empty stdout
  const allowRes = spawnSync("node", [BIN, "hook", "pre-tool", "--harness", "claude"], {
    input: JSON.stringify({ session_id: "s1", agent_type: "pay-warden", tool_name: "Edit", tool_input: { file_path: join(root, "services/payments/charge.ts") } }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    encoding: "utf8",
  });
  assert.equal(allowRes.status, 0);
  assert.equal(allowRes.stdout, "");

  // SubagentStop block
  const stopRes = spawnSync("node", [BIN, "hook", "subagent-stop", "--harness", "claude"], {
    input: JSON.stringify({ session_id: "s1", agent_type: "pay-warden", last_assistant_message: "no report here" }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    encoding: "utf8",
  });
  assert.equal(stopRes.status, 0);
  assert.equal(JSON.parse(stopRes.stdout).decision, "block");
});

test("--harness antigravity normalizes edit_file, write_file, run_command, invoke_subagent, and Stop", () => {
  const root = makeRepo({ configPath: ".agents/wardens.yaml", primerDir: ".agents/wardens" });
  const runAg = (which, payload) => {
    const r = spawnSync("node", [BIN, "hook", which, "--harness", "antigravity"], {
      input: JSON.stringify({ conversationId: "ag-1", workspacePaths: [root], ...payload }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: "", WARDEN_PROJECT_DIR: "" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  // invoke_subagent: bad brief denied, good brief allowed
  const badDispatch = runAg("pre-tool", {
    toolCall: { id: "c1", name: "invoke_subagent", args: { TypeName: "pay-warden", Role: "Fixer", Prompt: "just fix it" } },
  });
  assert.equal(badDispatch.decision, "deny");
  assert.match(badDispatch.reason, /MissionBrief rejected for pay-warden/);

  const goodDispatch = runAg("pre-tool", {
    toolCall: { id: "c2", name: "invoke_subagent", args: { TypeName: "pay-warden", Role: "Fixer", Prompt: VALID_BRIEF } },
  });
  assert.deepEqual(goodDispatch, { decision: "allow" });

  // edit_file: out-of-authority denied, in-authority allowed
  const badEdit = runAg("pre-tool", {
    agentType: "pay-warden",
    toolCall: { id: "c3", name: "edit_file", args: { Path: join(root, "services/auth/login.ts") } },
  });
  assert.equal(badEdit.decision, "deny");
  assert.match(badEdit.reason, /edit_file services\/auth\/login\.ts is outside edit authority/);

  const goodEdit = runAg("pre-tool", {
    agentType: "pay-warden",
    toolCall: { id: "c4", name: "edit_file", args: { Path: join(root, "services/payments/charge.ts") } },
  });
  assert.deepEqual(goodEdit, { decision: "allow" });

  // write_file: out-of-authority denied (also tests JSON-stringified args)
  const badWrite = runAg("pre-tool", {
    agentType: "pay-warden",
    toolCall: { id: "c5", name: "write_file", args: JSON.stringify({ Path: join(root, "services/auth/new.ts"), Content: "x" }) },
  });
  assert.equal(badWrite.decision, "deny");
  assert.match(badWrite.reason, /write_file services\/auth\/new\.ts/);

  // run_command: never-run and off-allowlist denied, allowlisted allowed
  const badRun = runAg("pre-tool", {
    agentType: "pay-warden",
    toolCall: { id: "c6", name: "run_command", args: { CommandLine: "git commit -m nope" } },
  });
  assert.equal(badRun.decision, "deny");
  assert.match(badRun.reason, /reserved for the parent/);

  const offAllowlist = runAg("pre-tool", {
    agentType: "pay-warden",
    toolCall: { id: "c7", name: "run_command", args: { CommandLine: "rm -rf services" } },
  });
  assert.equal(offAllowlist.decision, "deny");
  assert.match(offAllowlist.reason, /not in this warden's bash allowlist/);

  const goodRun = runAg("pre-tool", {
    agentType: "pay-warden",
    toolCall: { id: "c8", name: "run_command", args: { CommandLine: "npm test -- services/payments" } },
  });
  assert.deepEqual(goodRun, { decision: "allow" });

  // Stop / subagent-stop: invalid report -> continue, continuationActive -> allow, valid report -> allow
  const badStop = runAg("stop", { agentType: "pay-warden", lastAssistantMessage: "all done!", continuationActive: false });
  assert.equal(badStop.decision, "continue");
  assert.match(badStop.reason, /Your UpwardReport is invalid/);

  const retryStop = runAg("subagent-stop", { agentType: "pay-warden", lastAssistantMessage: "still no report", continuationActive: true });
  assert.deepEqual(retryStop, { decision: "allow" });

  const goodStop = runAg("subagent-stop", { agentType: "pay-warden", lastAssistantMessage: VALID_REPORT, continuationActive: false });
  assert.deepEqual(goodStop, { decision: "allow" });

  // Stop reads transcriptPath JSONL when lastAssistantMessage is omitted
  const transcriptPath = join(root, ".wardens/transcript.jsonl");
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(transcriptPath, JSON.stringify({ role: "assistant", content: VALID_REPORT }) + "\n");
  const transcriptStop = runAg("stop", { agentType: "pay-warden", transcriptPath, continuationActive: false });
  assert.deepEqual(transcriptStop, { decision: "allow" });

  // Ledger recorded all events with harness: "antigravity"
  const evs = ledger(root);
  assert.ok(evs.every((e) => e.harness === "antigravity"));
  assert.ok(evs.some((e) => e.event === "dispatch" && e.warden === "pay-warden"));
  assert.ok(evs.some((e) => e.event === "deny" && e.tool === "write_file"));
  assert.ok(evs.some((e) => e.event === "report" && e.valid === true));
});

test("--harness cursor and --harness opencode normalize events and format harness responses", () => {
  const root = makeRepo();
  assert.deepEqual(Object.keys(HARNESSES).sort(), ["antigravity", "claude", "cursor", "opencode"]);

  // Cursor
  const curDeny = handleHook("pre-tool", {
    workspace_roots: [root],
    agent_type: "pay-warden",
    command: "git push origin main",
  }, { harness: "cursor" });
  assert.equal(curDeny.canonical.action, "run");
  assert.equal(curDeny.response.permission, "deny");
  assert.match(curDeny.response.agentMessage, /reserved for the parent/);

  const curAllow = handleHook("pre-tool", {
    workspace_roots: [root],
    agent_type: "pay-warden",
    tool_name: "StrReplace",
    tool_input: { file_path: join(root, "services/payments/charge.ts") },
  }, { harness: "cursor" });
  assert.deepEqual(curAllow.response, { permission: "allow" });

  const curStop = handleHook("subagent-stop", {
    workspace_roots: [root],
    agent_type: "pay-warden",
    last_assistant_message: "done",
  }, { harness: "cursor" });
  assert.match(curStop.response.followup_message, /UpwardReport is invalid/);

  // OpenCode
  const ocDeny = handleHook("pre-tool", {
    directory: root,
    agent: "pay-warden",
    tool: "edit",
    args: { filePath: join(root, "services/auth/login.ts") },
  }, { harness: "opencode" });
  assert.equal(ocDeny.canonical.action, "edit");
  assert.equal(ocDeny.response.decision, "deny");
  assert.match(ocDeny.response.reason, /outside edit authority/);

  const ocAllow = handleHook("pre-tool", {
    directory: root,
    agent: "pay-warden",
    tool: "bash",
    args: { command: "npm test" },
  }, { harness: "opencode" });
  assert.deepEqual(ocAllow.response, { decision: "allow" });

  const ocDispatch = handleHook("pre-tool", {
    directory: root,
    tool: "task",
    args: { subagent_type: "pay-warden", prompt: WIDENING_BRIEF },
  }, { harness: "opencode" });
  assert.equal(ocDispatch.canonical.action, "dispatch");
  assert.equal(ocDispatch.response.decision, "deny");

  const ocStop = handleHook("subagent-stop", {
    directory: root,
    agent: "pay-warden",
    last_assistant_message: "nope",
  }, { harness: "opencode" });
  assert.equal(ocStop.response.decision, "block");

  // Unknown harness via CLI exits 2
  const unknown = spawnSync("node", [BIN, "hook", "pre-tool", "--harness", "bogus"], { input: "{}", encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown harness/);
});
