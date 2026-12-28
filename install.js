#!/usr/bin/env node
/**
 * install-guardrails — scaffolds the defense-in-depth guardrails kit into
 * a project, adapted to the agent(s)/IDE(s) you pick.
 *
 * Usage:
 *   node install.js                 # interactive
 *   node install.js --agents claude-code,antigravity --target . --yes
 *
 * No external dependencies on purpose, so it runs anywhere Node runs.
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { execSync } = require("child_process");
const crypto = require("crypto");
const { STACKS, detectStacks } = require("./stacks");
const {
  buildPolicyYaml, buildPreCommit, buildPrePush, buildCiWorkflow, buildGitlabCiYaml,
  buildChainShim, buildPassthroughHook, prependShim, renderPrevHookPath, HOOKS_WITH_STDIN,
} = require("./generate");

const KIT_ROOT = __dirname;
const TEMPLATES = path.join(KIT_ROOT, "templates");

const AGENTS = {
  "claude-code": {
    label: "Claude Code (VS Code / CLI)",
    files: [
      { src: "claude-code/settings.json", dest: ".claude/settings.json" },
      { src: "claude-code/hooks/pretooluse.js", dest: ".claude/hooks/pretooluse.js" },
    ],
  },
  "vscode-codex": {
    label: "VS Code with Codex (or Copilot-compatible agents)",
    files: [
      { src: "vscode-codex/hooks/security.json", dest: ".github/hooks/security.json" },
      { src: "vscode-codex/hooks/pretooluse.js", dest: ".github/hooks/pretooluse.js" },
      // Codex reads .codex/, not .github/hooks/.
      { src: "codex/hooks.json", dest: ".codex/hooks.json" },
      { src: "codex/hooks/pretooluse.js", dest: ".codex/hooks/pretooluse.js" },
    ],
  },
  antigravity: {
    label: "Antigravity",
    files: [
      { src: "antigravity/hooks.json", dest: ".agents/hooks.json" },
      { src: "antigravity/scripts/pretooluse.js", dest: ".agents/scripts/pretooluse.js" },
    ],
  },
  opencode: {
    label: "OpenCode",
    files: [
      { src: "opencode/plugins/guardrails.js", dest: ".opencode/plugins/guardrails.js" },
    ],
  },
};

// These are language-agnostic — they operate on shell/git/path semantics,
// not on the project's source language — so they're copied verbatim.
const COMMON_FILES = [
  { src: "common/package.json", dest: ".agent-security/package.json" },
  { src: "common/policy_engine.js", dest: ".agent-security/policy_engine.js" },
  { src: "common/policy_loader.js", dest: ".agent-security/policy_loader.js" },
  { src: "common/report.js", dest: ".agent-security/report.js" },
  { src: "common/final_check.js", dest: ".agent-security/final_check.js" },
  { src: "common/test_policy_engine.js", dest: ".agent-security/test_policy_engine.js" },
  // These three ship into the target on purpose: bootstrap.sh deletes its own
  // clone, so a kit-side-only uninstaller would be unreachable for most
  // installs. kit_manifest.js is the shared reader both of them use.
  { src: "common/kit_manifest.js", dest: ".agent-security/kit_manifest.js" },
  { src: "common/uninstall.js", dest: ".agent-security/uninstall.js" },
  { src: "common/toggle.js", dest: ".agent-security/toggle.js" },
  // Vendored, byte-identical, verified by checksum in CI — see vendor/VENDOR.md.
  { src: "common/vendor/js-yaml.js", dest: ".agent-security/vendor/js-yaml.js" },
  { src: "common/vendor/js-yaml.LICENSE", dest: ".agent-security/vendor/js-yaml.LICENSE" },
  { src: "common/vendor/VENDOR.md", dest: ".agent-security/vendor/VENDOR.md" },
  { src: "common/README.md", dest: ".agent-security/README.md" },
  { src: "common/POST_INSTALL.md", dest: ".agent-security/POST_INSTALL.md" },
  { src: "common/SELF_TEST_PROMPT.md", dest: ".agent-security/SELF_TEST_PROMPT.md" },
  { src: "common/AGENTS.md", dest: "AGENTS.md" },
  { src: "common/CLAUDE.md", dest: "CLAUDE.md" },
  { src: "common/GEMINI.md", dest: "GEMINI.md" },
];

// policy.yaml, .husky/pre-commit, .husky/pre-push, and the CI workflow are
// GENERATED from the detected/selected stack(s) — see generate.js — instead
// of being copied statically, since their content (which tests/lint to run,
// which extra commands are dangerous) is language-specific.

function parseArgs(argv) {
  const args = { agents: null, target: process.cwd(), yes: false, gitHooks: null, stacks: null, ci: null, uninstall: false, disable: false, enable: false, dryRun: false, chainHooks: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agents") args.agents = argv[++i].split(",").map((s) => s.trim());
    else if (a === "--stacks") args.stacks = argv[++i].split(",").map((s) => s.trim()).filter((s) => s !== "none");
    else if (a === "--target") args.target = path.resolve(argv[++i]);
    else if (a === "--yes" || a === "-y") args.yes = true;
    else if (a === "--git-hooks") {
      // Only consume the next token when it is actually this flag's value.
      // Unconditionally taking it meant the documented bare form swallowed
      // whatever followed: `--git-hooks --yes` parsed as gitHooks=true and NO
      // --yes, so a run scripted to be non-interactive sat waiting at a prompt.
      const next = argv[i + 1];
      if (next === "true" || next === "false") args.gitHooks = argv[++i] === "true";
      else args.gitHooks = true;
    }
    else if (a === "--ci") args.ci = argv[++i].trim(); // github | gitlab | none
    else if (a === "--uninstall") args.uninstall = true;
    else if (a === "--disable") args.disable = true;
    else if (a === "--enable") args.enable = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--no-chain-hooks") args.chainHooks = false;
    else if (a === "--help" || a === "-h") args.help = true;
  }
  return args;
}

// Best-effort: classify the target's git host from its `origin` remote so
// we generate the CI config that actually runs there (a GitHub Actions
// workflow is dead weight on GitLab, and vice versa). Falls back to
// "unknown" for self-hosted instances, missing remotes, or non-repos —
// callers must handle that case explicitly instead of guessing.
function detectGitHost(target) {
  let url;
  try {
    url = execSync("git remote get-url origin", { cwd: target, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch (e) {
    return "unknown";
  }
  if (/github\.com/i.test(url)) return "github";
  if (/gitlab/i.test(url)) return "gitlab";
  return "unknown";
}

function ask(rl, question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

function getInteractiveInput() {
  // When this script runs via `curl ... | bash`, stdin is the pipe that
  // fed the *script itself* — by the time node starts, that pipe is
  // already at EOF, so readline.question() never gets an answer and the
  // process exits silently without installing anything. Reopen the
  // controlling terminal directly so prompts work regardless of how the
  // installer was invoked.
  if (process.stdin.isTTY) return process.stdin;
  const devicePath = process.platform === "win32" ? "\\\\.\\CONIN$" : "/dev/tty";
  try {
    const fd = fs.openSync(devicePath, "r");
    return fs.createReadStream(null, { fd });
  } catch (e) {
    return null;
  }
}

async function selectAgents(rl) {
  const keys = Object.keys(AGENTS);
  console.log("\n¿Para qué agente(s)/IDE querés instalar los guardrails?\n");
  keys.forEach((k, i) => console.log(`  ${i + 1}) ${AGENTS[k].label}`));
  console.log(`  ${keys.length + 1}) Todos`);
  const answer = await ask(rl, `\nElegí uno o varios separados por coma (ej: 1,3) [${keys.length + 1}]: `);
  const trimmed = answer.trim() || String(keys.length + 1);
  if (trimmed === String(keys.length + 1)) return keys;
  const idxs = trimmed.split(",").map((s) => parseInt(s.trim(), 10) - 1);
  return idxs.filter((i) => i >= 0 && i < keys.length).map((i) => keys[i]);
}

// ── install manifest ──────────────────────────────────────────────────────
//
// Without a record of what we wrote, uninstalling can only guess — and guessing
// wrong either deletes the user's edits or leaves junk behind. Everything the
// uninstaller needs to be precise is captured here, including the state we
// changed *outside* our own files (core.hooksPath, .gitignore lines).
const MANIFEST_REL = ".agent-security/install-manifest.json";

const MANIFEST = {
  kitVersion: null,
  generatedAt: null,
  selection: {},
  files: [],
  newFiles: [],
  dirsCreated: [],
  git: { hooksPathBefore: null, hooksPathSet: null, chainedFrom: null, shims: [] },
  gitignore: { linesAdded: [], created: false },
  gitattributes: { linesAdded: [], created: false },
};

/**
 * SHA-256 over content with line endings normalized to \n.
 *
 * The normalization is not cosmetic: without it, a CRLF checkout makes every
 * untouched file hash differently from what we recorded, so the uninstaller
 * would classify the entire install as "modified" and delete nothing.
 */
function sha256Normalized(buffer) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer);
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/** POSIX-style relative path, so a manifest written on Windows reads on Linux. */
function manifestPath(destAbs) {
  return path.relative(TARGET_ROOT, destAbs).split(path.sep).join("/");
}

/**
 * What a previous install of this kit recorded, if there was one.
 *
 * The manifest is rebuilt from scratch on every run, and most of it should be:
 * it describes what is on disk now. But three of its fields describe things
 * that happened ONCE and cannot be observed a second time — the .gitignore and
 * .gitattributes lines we appended (a reinstall finds them already present and
 * appends nothing) and the directories we created (a reinstall finds them there
 * and creates nothing). Rebuilding those from a reinstall yields empty lists,
 * and the uninstaller then leaves our lines in the user's .gitignore and our
 * empty directories on disk, forever.
 *
 * Read as data, never trusted as truth: every carried-forward entry is checked
 * against what is actually on disk before it is kept.
 */
function loadPreviousManifest(target) {
  try {
    const raw = fs.readFileSync(path.join(target, MANIFEST_REL), "utf8");
    const m = JSON.parse(raw);
    return m && typeof m === "object" ? m : null;
  } catch (e) {
    return null; // absent, unreadable or corrupt — this is a first install
  }
}

function carryForwardPreviousManifest(target, prev) {
  if (!prev) return;

  // Directories: keep the ones a previous install created that are still there.
  for (const d of prev.dirsCreated || []) {
    if (!MANIFEST.dirsCreated.includes(d) && fs.existsSync(path.join(target, d))) {
      MANIFEST.dirsCreated.push(d);
    }
  }

  // Appended lines: keep the ones still present in the file. A line the user
  // deleted by hand is theirs to have deleted; we do not re-claim it.
  for (const key of ["gitignore", "gitattributes"]) {
    const record = prev[key];
    if (!record || !Array.isArray(record.linesAdded) || !record.linesAdded.length) continue;
    const file = path.join(target, key === "gitignore" ? ".gitignore" : ".gitattributes");
    let present;
    try {
      present = new Set(fs.readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()));
    } catch (e) {
      continue; // the file is gone; nothing of ours is left to take back
    }
    const stillOurs = record.linesAdded.filter((l) => present.has(l.trim()));
    for (const l of stillOurs) {
      if (!MANIFEST[key].linesAdded.includes(l)) MANIFEST[key].linesAdded.push(l);
    }
    // "We created this file" is a fact about the first install, not this one.
    if (record.created) MANIFEST[key].created = true;
  }
}

function recordFile(destAbs, content, status) {
  const p = manifestPath(destAbs);
  if (p === MANIFEST_REL) return; // the manifest never lists itself
  // "unchanged" is recorded exactly like "written": the bytes on disk ARE what
  // we would have written, so the file is ours and the uninstaller must still be
  // allowed to remove it. Recording it as "skipped" is what used to make a
  // reinstall silently disown the whole kit — uninstall then deleted nothing.
  if (status === "skipped") {
    MANIFEST.newFiles.push(p + ".new");
    MANIFEST.files.push({ path: p, sha256: sha256Normalized(content), status: "skipped" });
  } else {
    MANIFEST.files.push({ path: p, sha256: sha256Normalized(content), status: "written" });
  }
}

/** Remember directories we had to create, so uninstall can remove empty ones. */
function recordDirsCreated(destAbs) {
  let dir = path.dirname(destAbs);
  const created = [];
  while (dir.startsWith(TARGET_ROOT) && dir !== TARGET_ROOT && !fs.existsSync(dir)) {
    created.unshift(manifestPath(dir));
    dir = path.dirname(dir);
  }
  for (const d of created) {
    if (!MANIFEST.dirsCreated.includes(d)) MANIFEST.dirsCreated.push(d);
  }
}

/**
 * Is the file already on disk byte-for-byte what we are about to write?
 *
 * Compared with line endings normalized, for the same reason the manifest
 * hashes that way: a CRLF checkout on Windows is not an edit. When this is
 * true there is nothing to overwrite, so G4 has nothing left to protect — a
 * .new sibling would just be a copy of the file next to it, and a reinstall
 * would bury the user in them.
 */
function sameAsOnDisk(destAbs, content) {
  try {
    return sha256Normalized(fs.readFileSync(destAbs)) === sha256Normalized(content);
  } catch (e) {
    return false; // unreadable: treat as different, the .new path handles it
  }
}

function copyFile(srcRel, destAbs, { mode } = {}) {
  const src = path.join(TEMPLATES, srcRel);
  const content = fs.readFileSync(src);
  if (fs.existsSync(destAbs) && sameAsOnDisk(destAbs, content)) {
    if (mode) fs.chmodSync(destAbs, mode);
    console.log(`  = ${rel(destAbs)} (sin cambios)`);
    recordFile(destAbs, content, "unchanged");
    return "unchanged";
  }
  if (fs.existsSync(destAbs)) {
    const newPath = destAbs + ".new";
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.copyFileSync(src, newPath);
    if (mode) fs.chmodSync(newPath, mode);
    console.log(`  ⚠ ${rel(destAbs)} ya existe → escrito como ${rel(newPath)} (revisar/mergear a mano)`);
    recordFile(destAbs, content, "skipped");
    return "skipped";
  }
  recordDirsCreated(destAbs);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.copyFileSync(src, destAbs);
  if (mode) fs.chmodSync(destAbs, mode);
  console.log(`  ✓ ${rel(destAbs)}`);
  recordFile(destAbs, content, "written");
  return "written";
}

let TARGET_ROOT = process.cwd();

// Captured before this run writes anything, so a reinstall can carry forward
// what the first install did and cannot observe a second time.
let PREVIOUS_MANIFEST = null;
function rel(p) {
  return path.relative(TARGET_ROOT, p) || ".";
}

function writeText(destAbs, content, { mode } = {}) {
  if (fs.existsSync(destAbs) && sameAsOnDisk(destAbs, content)) {
    if (mode) fs.chmodSync(destAbs, mode);
    console.log(`  = ${rel(destAbs)} (sin cambios)`);
    recordFile(destAbs, content, "unchanged");
    return "unchanged";
  }
  if (fs.existsSync(destAbs)) {
    const newPath = destAbs + ".new";
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.writeFileSync(newPath, content);
    if (mode) fs.chmodSync(newPath, mode);
    console.log(`  ⚠ ${rel(destAbs)} ya existe → escrito como ${rel(newPath)} (revisar/mergear a mano)`);
    recordFile(destAbs, content, "skipped");
    return "skipped";
  }
  recordDirsCreated(destAbs);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.writeFileSync(destAbs, content);
  if (mode) fs.chmodSync(destAbs, mode);
  console.log(`  ✓ ${rel(destAbs)}`);
  recordFile(destAbs, content, "written");
  return "written";
}

/**
 * Write the manifest.
 *
 * DECLARED EXCEPTION TO G4: this overwrites rather than writing a `.new`
 * sibling. It is a derived artifact, not user content — an
 * install-manifest.json.new would help nobody and would break the uninstaller,
 * which needs exactly one authoritative record. This is the only file in the
 * kit exempt from never-overwrite.
 *
 * A failure here does not fail the install: everything else is already on disk.
 * But the user has to be told, because without a manifest the uninstaller
 * refuses to operate.
 */
function writeManifest(target) {
  const dest = path.join(target, MANIFEST_REL);
  try {
    MANIFEST.generatedAt = new Date().toISOString();
    try {
      MANIFEST.kitVersion = require("./package.json").version || null;
    } catch (e) {
      MANIFEST.kitVersion = null;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify(MANIFEST, null, 2) + "\n");
    console.log(`  ✓ ${rel(dest)}`);
    return true;
  } catch (e) {
    console.log(
      `  ⚠ No pude escribir ${rel(dest)} (${e.message}). La instalación quedó completa, ` +
        `pero sin manifest el desinstalador no va a poder operar.`
    );
    return false;
  }
}

async function selectStacks(rl, target) {
  const detected = detectStacks(target);
  const keys = Object.keys(STACKS);
  console.log("\nDetección de stack:");
  if (detected.length) {
    detected.forEach((k) => console.log(`  ✓ ${STACKS[k].label} (detectado por ${STACKS[k].markers.join("/")})`));
  } else {
    console.log("  (no se detectó ningún stack conocido en el directorio raíz)");
  }
  keys.forEach((k, i) => {
    if (!detected.includes(k)) console.log(`  ${i + 1}) ${STACKS[k].label} — no detectado`);
  });
  const suggestion = detected.length ? detected.map((k) => keys.indexOf(k) + 1).join(",") : "ninguno";
  const answer = await ask(
    rl,
    `\n¿Confirmás estos stacks? Enter para aceptar los detectados, o listá números separados por coma (0 = ninguno) [${suggestion}]: `
  );
  const trimmed = answer.trim();
  if (trimmed === "") return detected;
  if (trimmed === "0") return [];
  const idxs = trimmed.split(",").map((s) => parseInt(s.trim(), 10) - 1);
  return idxs.filter((i) => i >= 0 && i < keys.length).map((i) => keys[i]);
}

// git never runs hooks under .husky/ on its own — it only looks in
// .git/hooks/ unless core.hooksPath points somewhere else. Writing the
// hook files without this leaves them as inert text files, so we set it
// automatically whenever the target is already a git repo.
function configureHooksPath(target) {
  if (!fs.existsSync(path.join(target, ".git"))) return "no-git";
  try {
    execSync("git config core.hooksPath .husky", { cwd: target, stdio: "ignore" });
    MANIFEST.git.hooksPathSet = ".husky";
    return "configured";
  } catch (e) {
    return "failed";
  }
}

// ── chaining the project's pre-existing hooks (G12) ───────────────────────
//
// Pointing core.hooksPath at .husky/ does not make .husky win over whatever was
// there before — it makes git stop looking at the old directory at all. So a
// project with its own hooks loses them, silently, including hook types we do
// not generate and therefore do not even replace. Breaking a project's existing
// safeguard while installing a safeguard is the exact failure this kit is for.
//
// This detects what was effective BEFORE we touch anything, so main() can shim
// it. Read-only: it decides, it does not write.

/** Hooks git never executes, so there is nothing to chain. */
function isChainableHookFile(dirAbs, name) {
  if (name.endsWith(".sample")) return false;
  const p = path.join(dirAbs, name);
  let st;
  try {
    st = fs.statSync(p);
  } catch (e) {
    return false;
  }
  if (!st.isFile()) return false;
  // X_OK matches git's own behavior on POSIX, where it skips hooks that are not
  // executable. On Windows this is permissive, which also matches git there.
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * On a reinstall, `core.hooksPath` is already `.husky` — ours. Reading that as
 * "the value to go back to" would be wrong twice over: it would make
 * `--uninstall` point git at a `.husky/` it just deleted, and it would drop the
 * chaining the first install set up. The previous install recorded the real
 * answer, so use it.
 */
function inheritPreviousHooksPath(target) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(target, MANIFEST_REL), "utf8"));
    return m && m.git ? m.git.hooksPathBefore || null : null;
  } catch (e) {
    return null; // no manifest, or unreadable — git's default is "unset"
  }
}

function detectPreviousHooks(target) {
  if (!fs.existsSync(path.join(target, ".git"))) {
    return { mode: "none", reason: "no-git", hooks: [] };
  }

  let previous = null;
  try {
    previous =
      execSync("git config --get core.hooksPath", {
        cwd: target,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null;
  } catch (e) {
    previous = null; // not set, which is git's default
  }

  // Reinstall: what is there now is ours, so look through it to what the project
  // had before the first install.
  const isOurs = (v) =>
    v && !path.isAbsolute(v) && path.relative(target, path.resolve(target, v)).split(path.sep)[0] === ".husky";
  if (isOurs(previous)) {
    previous = inheritPreviousHooksPath(target);
    if (isOurs(previous)) previous = null; // a manifest that recorded itself; treat as unset
  }

  // Recorded whatever the outcome: without the previous value, uninstall can
  // only --unset, which is wrong for a project that had its own hooksPath.
  MANIFEST.git.hooksPathBefore = previous;

  let dirAbs;
  let ref;

  if (previous) {
    if (path.isAbsolute(previous)) {
      return { mode: "unsafe", reason: "absolute", previous, hooks: [] };
    }
    const resolved = path.resolve(target, previous);
    const rel = path.relative(target, resolved);
    if (rel.startsWith("..")) {
      return { mode: "unsafe", reason: "outside", previous, hooks: [] };
    }
    dirAbs = resolved;
    // Committed config means the same thing on every machine — use it verbatim.
    ref = { kind: "literal", dir: previous.replace(/\\/g, "/").replace(/\/+$/, "") };
  } else {
    let commonDir;
    try {
      commonDir = execSync("git rev-parse --git-common-dir", {
        cwd: target,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch (e) {
      return { mode: "unsafe", reason: "unreadable", previous, hooks: [] };
    }
    dirAbs = path.join(path.resolve(target, commonDir), "hooks");
    // NOT committed, so it has to be resolved at run time — each developer
    // chains their own local hooks. See renderPrevHookPath() in generate.js for
    // why this is --git-common-dir and not --git-path hooks.
    ref = { kind: "gitdir" };
  }

  if (!fs.existsSync(dirAbs)) {
    return { mode: "none", reason: "no-previous-dir", previous, hooks: [] };
  }

  let entries;
  try {
    entries = fs.readdirSync(dirAbs);
  } catch (e) {
    return { mode: "unsafe", reason: "unreadable", previous, dir: dirAbs, hooks: [] };
  }

  const hooks = entries.filter((name) => isChainableHookFile(dirAbs, name)).sort();
  if (!hooks.length) {
    return { mode: "none", reason: "nothing-to-chain", previous, dir: dirAbs, hooks: [] };
  }
  return { mode: "chain", previous, dir: dirAbs, ref, hooks };
}

/**
 * Is the hook already on disk chained to this same origin?
 *
 * Matters on reinstall: G4 makes us write a `.new` rather than overwrite, and
 * without this check that looks like "chaining failed" — when in fact the file
 * sitting there is the chain we wrote last time and everything is fine. It also
 * catches the case that is NOT fine: a `.husky/<hook>` chained to some other
 * directory, or not chained at all.
 */
function existingHookAlreadyChained(destAbs, hookName, ref) {
  let text;
  try {
    text = fs.readFileSync(destAbs, "utf8");
  } catch (e) {
    return false;
  }
  return text.includes("guardrails-kit: chained hook") &&
    text.includes(`__gk_prev=${renderPrevHookPath(hookName, ref)}`);
}

/** Human-readable origin, for console output and the manifest. */
function chainOriginLabel(detected) {
  if (!detected.ref) return null;
  return detected.ref.kind === "literal" ? detected.ref.dir : ".git/hooks";
}

/**
 * The three cases where the user decides, not us. Common thread: we cannot
 * write a shim that would be correct, so taking core.hooksPath would silence
 * their hooks with nothing standing in for them.
 */
function explainUnsafeChain(detected) {
  const head = "\n  ⚠ No toco 'core.hooksPath'. Esto es lo que encontré:";
  const tail =
    "\n\n     Los hooks del kit quedaron escritos en .husky/ pero git no los va a ejecutar\n" +
    "     hasta que vos configures 'core.hooksPath'. Lo dejo en tus manos porque\n" +
    "     configurarlo yo haría que git deje de mirar tu directorio actual, y tus\n" +
    "     hooks dejarían de correr sin que nada avise.\n" +
    "     Si querés seguir igual: git config core.hooksPath .husky";

  if (detected.reason === "absolute") {
    return (
      `${head}\n     'core.hooksPath' ya apunta a '${detected.previous}', que es un path absoluto.\n` +
      "     No puedo encadenarlo: el shim se commitea, y un path absoluto de tu máquina\n" +
      "     no significa nada en la de otra persona del equipo." +
      tail
    );
  }
  if (detected.reason === "outside") {
    return (
      `${head}\n     'core.hooksPath' apunta a '${detected.previous}', que resuelve afuera del repo.\n` +
      "     Mismo problema que con un path absoluto: no es algo que pueda quedar\n" +
      "     commiteado y seguir siendo válido para el resto del equipo." +
      tail
    );
  }
  return (
    `${head}\n     No pude leer el directorio de hooks anterior` +
    (detected.dir ? ` (${rel(detected.dir)})` : "") +
    ".\n     Sin poder ver qué hay ahí no puedo encadenarlo, y no voy a apagarlo a ciegas." +
    tail
  );
}

// El payload corre sobre Node, así que "¿está Node?" no se puede responder
// desde acá: si esto corre, Node existe. Lo que sí se puede chequear es si la
// versión alcanza y si `node` resuelve como comando pelado — los hooks
// generados lo invocan así. Lo que NO se puede ver es el PATH del harness
// (un IDE abierto desde el escritorio no hereda el node de nvm/asdf), y eso
// se avisa en vez de darlo por verificado.
const MIN_PAYLOAD_NODE_MAJOR = 16;

function checkNodeRuntime() {
  const version = process.versions.node;
  const major = parseInt(String(version).split(".")[0], 10);
  let onPath = false;
  try {
    execSync("node --version", { stdio: "ignore" });
    onPath = true;
  } catch (e) {
    onPath = false;
  }
  return { version, major, majorOk: Number.isFinite(major) && major >= MIN_PAYLOAD_NODE_MAJOR, onPath };
}

/**
 * Does git currently ignore the vendored engine?
 *
 * `git check-ignore` is the only authority worth asking: it accounts for the
 * root .gitignore, nested ones, `.git/info/exclude` and `core.excludesFile`, in
 * git's own precedence order. Reimplementing that by parsing .gitignore
 * ourselves would be its own bug farm, and getting it subtly wrong here means
 * reporting "committable" about something that is not.
 *
 * true = ignored, false = not ignored, null = unknowable (not a git repo, or no
 * git on PATH). null is not false: we say nothing rather than promise anything.
 */
function vendorIgnoredStatus(target) {
  try {
    execSync("git check-ignore -q .agent-security/vendor/js-yaml.js", { cwd: target, stdio: "ignore" });
    return true; // exit 0 — a pattern matches it
  } catch (e) {
    if (e && e.status === 1) return false; // exit 1 — no pattern matches
    return null; // exit 128 / ENOENT — not a repo, or git unavailable
  }
}

/**
 * Keep the generated git hooks LF-only, in every clone.
 *
 * A hook checked out with CRLF dies on Linux and macOS with
 * `/usr/bin/env: 'sh\r': No such file or directory` — and `core.autocrlf=true`,
 * the default on Windows installs of Git, produces exactly that for anyone who
 * clones after a Windows developer commits. The hook is still there, still
 * executable, and still never runs.
 *
 * Additive and line-exact like ensureGitignore, recorded in the manifest so the
 * uninstaller takes back its own lines and nothing else.
 */
function ensureGitattributes(target) {
  const ga = path.join(target, ".gitattributes");
  const lines = [
    "# Los git hooks tienen que quedar con LF en cualquier sistema: uno con CRLF",
    "# falla en Linux/macOS con 'sh\\r: No such file or directory' y no corre nunca.",
    ".husky/** text eol=lf",
  ];
  let existing = "";
  const preexisting = fs.existsSync(ga);
  if (preexisting) existing = fs.readFileSync(ga, "utf8");
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = lines.filter((l) => !present.has(l));
  if (!missing.length) return missing;
  fs.appendFileSync(ga, (existing.endsWith("\n") || existing === "" ? "" : "\n") + missing.join("\n") + "\n");
  console.log(`  ✓ ${rel(ga)} actualizado (los hooks quedan con LF en cualquier clon)`);
  MANIFEST.gitattributes.linesAdded = missing;
  MANIFEST.gitattributes.created = !preexisting;
  return missing;
}

/**
 * Will the exec bit on the generated hooks survive this developer's commit?
 *
 * We chmod 0o755, but git only records mode 100755 when `core.filemode` is on —
 * and on Windows it is off, so the hooks get committed 100644. Git then
 * SILENTLY refuses to run them for every teammate on Linux or macOS: same class
 * of failure as core.hooksPath, installed and visible and enforcing nothing.
 *
 * The installer cannot fix this itself. `git update-index --chmod=+x` only works
 * on tracked files, and ours are untracked until the user commits them — and
 * staging on their behalf is exactly what G17 forbids. So: detect it, and hand
 * over the one command that fixes it, instead of letting them find out from a
 * colleague whose hooks never fired.
 */
function fileModeWillBeLost(target) {
  if (!fs.existsSync(path.join(target, ".git"))) return false;
  try {
    const v = execSync("git config --get core.filemode", {
      cwd: target,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return v === "false";
  } catch (e) {
    // Unset: git's default is true wherever it can honor the bit. Windows writes
    // it false at init, so an unset value means we are not on that platform.
    return false;
  }
}

function ensureGitignore(target) {
  const gi = path.join(target, ".gitignore");
  const lines = [
    ".agent-security/audit.log",
    ".agent-security/completion_reports.log",
    "*.new",
    // The vendored js-yaml has to survive `git add`, and in three ecosystems it
    // does not by default: PHP/Composer, Go and Ruby all ship a `vendor` line,
    // and an unanchored one matches a directory of that name at ANY depth —
    // including ours. Measured against the seven spellings in common use:
    // `vendor`, `vendor/`, `**/vendor` and `**/vendor/**` all swallow
    // `.agent-security/vendor/`; only the root-anchored `/vendor` forms do not.
    //
    // The consequence is not cosmetic. The files get written, the installer
    // reports success, the developer commits — and everyone who clones gets an
    // engine that cannot require its own YAML parser, at which point the adapter
    // correctly fails closed (G2) and denies EVERY tool call, `git status`
    // included. A whole team blocked by a missing file nobody was told about.
    //
    // Two negations, not one. `!.agent-security/vendor` re-includes the
    // directory so git descends into it at all — without it, a `vendor/`
    // pattern keeps the directory excluded and nothing inside can ever be
    // re-included. `!.agent-security/vendor/**` then covers the patterns that
    // match the files directly rather than the directory (`**/vendor/**`),
    // which the directory line alone does not fix. Verified: together they
    // clear all six biting spellings; separately, each leaves one open.
    //
    // Emitted unconditionally, not only when a `vendor` pattern is present. A
    // negation that matches nothing is two inert lines; a missing one is a
    // blocked team — and the risk usually arrives *after* install day, when
    // someone adds a PHP or Go component and its .gitignore along with it.
    "# The guardrail engine ships a vendored js-yaml that must stay committable:",
    "# an unanchored `vendor` rule (PHP, Go, Ruby) would swallow it, and without",
    "# it a fresh clone denies every tool call.",
    "!.agent-security/vendor",
    "!.agent-security/vendor/**",
  ];
  let existing = "";
  const preexisting = fs.existsSync(gi);
  if (preexisting) existing = fs.readFileSync(gi, "utf8");
  // Line-exact, not substring. `!.agent-security/vendor` is a prefix of
  // `!.agent-security/vendor/**`, so an `includes()` test would call the first
  // "already present" whenever the second is — silently skipping the line that
  // does the actual re-including for `vendor/`-style patterns.
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = lines.filter((l) => !present.has(l));
  if (missing.length) {
    fs.appendFileSync(gi, (existing.endsWith("\n") || existing === "" ? "" : "\n") + missing.join("\n") + "\n");
    const entries = missing.filter((l) => !l.startsWith("#")).length;
    console.log(`  ✓ ${rel(gi)} actualizado (${entries} entradas)`);
    // Record only what we actually appended. Lines the project already had are
    // not ours to remove on uninstall.
    MANIFEST.gitignore.linesAdded = missing;
    // Whether the file is ours matters on the way out: reverting our lines from
    // a .gitignore we created leaves an empty file behind, which is leftover
    // junk; reverting them from one the project already had must not.
    MANIFEST.gitignore.created = !preexisting;
  }
  // Measure, do not predict. The two negations above clear every spelling we
  // know of, but a .gitignore nested inside .agent-security/, or something
  // exotic, can still win — and shipping an uncommittable engine while printing
  // a ✓ is exactly the silent failure this block exists to prevent. Ask git.
  if (vendorIgnoredStatus(target) === true) {
    console.log(
      `  ⚠ git SIGUE ignorando .agent-security/vendor/ — el motor no se va a commitear.\n` +
        `     Quien clone el repo queda con un motor que no carga, y el hook deniega\n` +
        `     TODAS las tool calls, 'git status' incluido. Averiguá qué regla lo tapa:\n` +
        `       git check-ignore -v .agent-security/vendor/js-yaml.js`
    );
  }
  return missing;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
install-guardrails

  --agents claude-code,vscode-codex,antigravity,opencode   Salta el prompt de agentes
  --stacks node,php,java-maven,java-gradle,python  Salta la detección de stack ("none" = ninguno)
  --target <dir>                                  Directorio del proyecto (default: cwd)
  --git-hooks / --git-hooks false                  Instalar hooks de Husky + workflow de CI
  --ci github|gitlab|none                          Motor de CI a generar (default: autodetecta el remote 'origin')
  --yes                                            No preguntar confirmaciones
  --uninstall                                      Sacar el kit del proyecto (muestra el plan y pide confirmación)
  --disable                                        Apagar el enforcement sin borrar nada (pide confirmación)
  --enable                                         Volver a encenderlo
  --dry-run                                        Con --uninstall/--disable/--enable: mostrar el plan y no tocar nada
  --no-chain-hooks                                 No encadenar los git hooks que el proyecto ya tenia (por defecto si)

Stacks soportados: ${Object.keys(STACKS).join(", ")}
`);
    return;
  }

  TARGET_ROOT = args.target;
  PREVIOUS_MANIFEST = loadPreviousManifest(TARGET_ROOT);

  // Delegate to the scripts that live in the target. Each operation has exactly
  // one home (.agent-security/uninstall.js, .agent-security/toggle.js) so the
  // two entry points can never drift — and those copies work with no kit
  // present, which is the common case after bootstrap.sh deletes its own clone.
  const modes = [args.uninstall && "uninstall", args.disable && "disable", args.enable && "enable"].filter(Boolean);
  if (modes.length > 1) {
    console.error(`--${modes.join(" y --")} son mutuamente excluyentes. Elegí una sola.`);
    process.exit(1);
  }
  if (modes.length === 1) {
    const mode = modes[0];
    const script = mode === "uninstall" ? "uninstall.js" : "toggle.js";
    const installed = path.join(TARGET_ROOT, ".agent-security", script);
    if (!fs.existsSync(installed)) {
      console.error(
        [
          `No encontré ${path.relative(process.cwd(), installed) || installed}.`,
          "",
          "Ese script lo instala el propio kit y es el que sabe qué tocar. Si no está,",
          "puede que este proyecto no tenga el kit instalado, o que se haya instalado",
          "con una versión anterior.",
        ].join("\n")
      );
      process.exit(1);
    }
    const passthrough = mode === "uninstall" ? [] : [`--${mode}`];
    if (args.yes) passthrough.push("--yes");
    if (args.dryRun) passthrough.push("--dry-run");
    const res = require("child_process").spawnSync("node", [installed, ...passthrough], {
      cwd: TARGET_ROOT,
      stdio: "inherit",
    });
    process.exit(res.status === null ? 1 : res.status);
  }

  fs.mkdirSync(TARGET_ROOT, { recursive: true });

  let stacks = args.stacks;
  let selected = args.agents;
  let installGitHooks = args.gitHooks;

  const needsPrompt = stacks === null || selected === null || installGitHooks === null;
  let rl = null;
  if (needsPrompt) {
    const input = getInteractiveInput();
    if (!input) {
      console.error(
        "\nNo hay una terminal interactiva disponible para preguntar (esto pasa " +
          "seguido con `curl | bash` en algunos entornos). Pasá los valores explícitamente:\n\n" +
          "  ... | bash -s -- --stacks node --agents claude-code --git-hooks true --yes\n\n" +
          `Stacks válidos: ${Object.keys(STACKS).join(", ")} (o "none")\n` +
          `Agentes válidos: ${Object.keys(AGENTS).join(", ")}\n`
      );
      process.exit(1);
    }
    rl = readline.createInterface({ input, output: process.stdout });
  }

  if (!stacks) stacks = await selectStacks(rl, TARGET_ROOT);
  if (!selected) selected = await selectAgents(rl);
  if (installGitHooks === null) {
    const answer = await ask(rl, "\n¿Instalar también git hooks (Husky) + workflow de CI de referencia? [S/n]: ");
    installGitHooks = !/^n/i.test(answer.trim());
  }

  let ciHost = args.ci;
  if (ciHost && !["github", "gitlab", "none"].includes(ciHost)) {
    console.error(`Valor inválido para --ci: ${ciHost}. Válidos: github, gitlab, none`);
    process.exit(1);
  }
  if (installGitHooks && !ciHost) {
    const detected = detectGitHost(TARGET_ROOT);
    if (detected === "unknown" && rl) {
      const answer = await ask(
        rl,
        "\nNo pude detectar el host git del remote 'origin'. ¿Qué CI generar? " +
          "1) GitHub Actions  2) GitLab CI  3) Ninguno (configurarlo a mano) [3]: "
      );
      ciHost = { "1": "github", "2": "gitlab" }[answer.trim()] || "none";
    } else {
      ciHost = detected;
    }
  }
  if (rl) rl.close();

  const invalidStacks = (stacks || []).filter((s) => !STACKS[s]);
  if (invalidStacks.length) {
    console.error(`Stacks desconocidos: ${invalidStacks.join(", ")}. Válidos: ${Object.keys(STACKS).join(", ")}`);
    process.exit(1);
  }
  const invalid = (selected || []).filter((s) => !AGENTS[s]);
  if (invalid.length) {
    console.error(`Agentes desconocidos: ${invalid.join(", ")}. Válidos: ${Object.keys(AGENTS).join(", ")}`);
    process.exit(1);
  }
  if (!selected || selected.length === 0) {
    console.error("No se seleccionó ningún agente. Nada para instalar.");
    process.exit(1);
  }

  console.log(`\nInstalando en: ${TARGET_ROOT}`);
  console.log(`Stack(s): ${stacks.length ? stacks.map((s) => STACKS[s].label).join(", ") : "ninguno (genérico)"}\n`);

  console.log("Motor de políticas compartido (.agent-security/, AGENTS.md, CLAUDE.md, GEMINI.md):");
  COMMON_FILES.forEach((f) => copyFile(f.src, path.join(TARGET_ROOT, f.dest)));
  writeText(path.join(TARGET_ROOT, ".agent-security/policy.yaml"), buildPolicyYaml(stacks));

  for (const key of selected) {
    console.log(`\n${AGENTS[key].label}:`);
    AGENTS[key].files.forEach((f) => copyFile(f.src, path.join(TARGET_ROOT, f.dest)));
  }

  let hooksPathStatus = null;
  let chained = null;
  if (installGitHooks) {
    console.log("\nGit hooks (generados según el/los stack(s)):");

    // Detect BEFORE writing anything: the shim has to be part of the generated
    // hook's content so the manifest hash covers it and --uninstall removes it.
    chained = args.chainHooks === false ? { mode: "none", reason: "opted-out", hooks: [] } : detectPreviousHooks(TARGET_ROOT);

    const ours = { "pre-commit": buildPreCommit(stacks), "pre-push": buildPrePush(stacks) };
    let shimFailures = 0;

    if (chained.mode === "chain") {
      const origin = chainOriginLabel(chained);
      console.log(`  → El proyecto ya tenía hooks en ${origin}. Los voy a encadenar en vez de silenciarlos.`);
      for (const hook of chained.hooks) {
        const shim = buildChainShim(hook, chained.ref, { duplicateStdin: HOOKS_WITH_STDIN.includes(hook) });
        const dest = path.join(TARGET_ROOT, ".husky", hook);
        let status;
        if (Object.prototype.hasOwnProperty.call(ours, hook)) {
          // One of the two we generate: the shim goes at the top of our hook.
          status = writeText(dest, prependShim(ours[hook], shim), { mode: 0o755 });
          delete ours[hook];
        } else {
          // A type we do not generate at all. Without a passthrough it simply
          // stops running, with nothing to replace it.
          status = writeText(dest, buildPassthroughHook(hook, chained.ref), { mode: 0o755 });
        }
        if (status === "unchanged") {
          // A reinstall over our own work, byte for byte. Nothing was written and
          // nothing needs to be: the hook on disk already chains the same origin.
          console.log(`    ✓ ${hook} ya estaba encadenado (idéntico al que generaríamos)`);
          MANIFEST.git.shims.push(hook);
        } else if (status === "skipped" && existingHookAlreadyChained(dest, hook, chained.ref)) {
          // Same origin chained, but the file differs from what we would write
          // (an edit of ours, or an older kit version). G4 keeps theirs.
          console.log(`    ✓ ${hook} ya estaba encadenado (dejo el que hay; revisá el .new si querés el nuevo)`);
          MANIFEST.git.shims.push(hook);
        } else if (status === "skipped") {
          // G4: we never overwrite. But a .new nobody merges is a hook that does
          // not run, so this is a failure for chaining purposes, not a success.
          shimFailures++;
          console.log(`    ⚠ ${hook}: ya existía un .husky/${hook} sin el encadenamiento — queda pendiente que lo mergees.`);
        } else {
          console.log(`    ✓ ${hook} encadenado (corre primero el tuyo, y si falla se corta ahí)`);
          MANIFEST.git.shims.push(hook);
        }
      }
      MANIFEST.git.chainedFrom = origin;
    }

    // Whatever was not chained gets written plain.
    Object.entries(ours).forEach(([hook, content]) =>
      writeText(path.join(TARGET_ROOT, ".husky", hook), content, { mode: 0o755 })
    );

    if (chained.mode === "unsafe") {
      // Taking core.hooksPath here would silence hooks we could not shim.
      hooksPathStatus = "unsafe-skipped";
      console.log(explainUnsafeChain(chained));
    } else if (shimFailures) {
      hooksPathStatus = "unsafe-skipped";
      console.log(
        `\n  ⚠ No configuro 'core.hooksPath' porque ${shimFailures} hook(s) no se pudieron encadenar.\n` +
          "     Si lo configurara igual, git dejaría de mirar el directorio anterior y esos\n" +
          "     hooks tuyos dejarían de correr sin avisar. Mergeá los .new de .husky/ y después\n" +
          "     corré 'git config core.hooksPath .husky'."
      );
    } else {
      hooksPathStatus = configureHooksPath(TARGET_ROOT);
    }
    if (hooksPathStatus === "configured") {
      console.log("  ✓ git config core.hooksPath .husky (los hooks van a correr solos desde ahora)");
    } else if (hooksPathStatus === "failed") {
      console.log("  ⚠ No pude correr 'git config core.hooksPath .husky' automáticamente — corrélo a mano.");
    } else {
      console.log(
        "  ⚠ Todavía no es un repo git — corré 'git init' y después 'git config core.hooksPath .husky' " +
          "para que estos hooks se activen (si no, quedan escritos pero git nunca los ejecuta)."
      );
    }

    if (ciHost === "github") {
      console.log("\nCI (GitHub Actions — remote 'origin' detectado en github.com):");
      writeText(path.join(TARGET_ROOT, ".github/workflows/security.yml"), buildCiWorkflow(stacks));
    } else if (ciHost === "gitlab") {
      console.log("\nCI (GitLab CI — remote 'origin' detectado en GitLab):");
      writeText(path.join(TARGET_ROOT, ".gitlab-ci.yml"), buildGitlabCiYaml(stacks));
    } else {
      console.log(
        "\nCI: no se generó ningún archivo — no se detectó (ni se indicó con --ci) un host " +
          "soportado. Corré de nuevo con --ci github o --ci gitlab, o armá tu pipeline a mano " +
          "usando .agent-security/test_policy_engine.js y los checks de RULES.md como referencia."
      );
    }
  }

  console.log("\nProtecciones extra:");
  ensureGitignore(TARGET_ROOT);
  if (installGitHooks) ensureGitattributes(TARGET_ROOT);

  // Last, so it records everything above it. This is what makes uninstalling a
  // verifiable operation instead of a guess.
  MANIFEST.selection = {
    agents: selected,
    stacks: stacks,
    ciHost: installGitHooks ? ciHost || "none" : "none",
    gitHooks: !!installGitHooks,
  };
  carryForwardPreviousManifest(TARGET_ROOT, PREVIOUS_MANIFEST);
  writeManifest(TARGET_ROOT);

  const execBitStep =
    installGitHooks && fileModeWillBeLost(TARGET_ROOT)
      ? "\n     [obligatorio] Tu git no guarda el bit de ejecución (core.filemode=false, el" +
        "\n     default en Windows). Si commiteás los hooks así, git los va a IGNORAR en" +
        "\n     silencio en cada clon de Linux/macOS. Después de 'git add', corré una vez:" +
        "\n       git update-index --chmod=+x .husky/pre-commit .husky/pre-push" +
        "\n     No puedo hacerlo yo: sólo funciona sobre archivos ya trackeados, y este kit" +
        "\n     no toca el índice de tu repo. El CI generado lo verifica igual y falla si falta."
      : "";

  const hooksStep = !installGitHooks
    ? "  4. (omitido) No se instalaron git hooks en esta corrida."
    : hooksPathStatus === "configured"
    ? "  4. [listo] 'core.hooksPath' ya apunta a .husky — los hooks corren solos desde el próximo commit/push."
    : hooksPathStatus === "no-git"
    ? "  4. [obligatorio] Corré 'git init' y después 'git config core.hooksPath .husky' — sin esto los hooks generados no hacen nada."
    : hooksPathStatus === "unsafe-skipped"
    ? "  4. [decisión tuya] No configuré 'core.hooksPath' para no apagarte hooks tuyos que no pude encadenar — ver el detalle más arriba."
    : "  4. [obligatorio] Corré 'git config core.hooksPath .husky' a mano — no se pudo configurar automáticamente.";
  const hooksStepFull = hooksStep + execBitStep;

  const ciStep = !installGitHooks
    ? "  5. (omitido) No se instalaron git hooks/CI en esta corrida — volvé a correr el instalador si los querés."
    : ciHost === "github"
    ? "  5. [recomendado] Configurar branch protection en GitHub apuntando a '.github/workflows/security.yml'."
    : ciHost === "gitlab"
    ? "  5. [recomendado] Configurar merge request approval rules / push rules en GitLab apuntando al pipeline '.gitlab-ci.yml'."
    : "  5. [pendiente] No se generó CI — armalo a mano o volvé a correr el instalador con --ci github|gitlab.";

  // Built from what this run actually did, not from what it might have done: a
  // step that says "ya existía uno con ese nombre" when nothing was skipped
  // teaches the reader to skim the list instead of acting on it.
  const newFilesStep = MANIFEST.newFiles.length
    ? `  3. [obligatorio] Revisar y mergear a mano ${MANIFEST.newFiles.length} archivo(s) *.new: ya existía uno con ese nombre, así que no lo pisé.`
    : "  3. [no aplica] No se escribió ningún *.new: no había nada que pisar.";

  const nodeInfo = checkNodeRuntime();
  const nodeWarnings = [];
  if (!nodeInfo.majorOk) {
    nodeWarnings.push(
      `     ⚠ Estás corriendo Node ${nodeInfo.version}; el motor necesita >= ${MIN_PAYLOAD_NODE_MAJOR}. ` +
        `Actualizá Node antes de confiar en los guardrails.`
    );
  }
  if (!nodeInfo.onPath) {
    nodeWarnings.push(
      "     ⚠ 'node' no resuelve como comando pelado en este PATH. Los hooks generados " +
        "lo invocan así ('node .agent-security/...'), o sea que no van a correr hasta que lo agregues al PATH."
    );
  }
  const nodeStep = [
    `  1. [listo] No hay dependencias que instalar: el motor corre con Node ` +
      `(detectado: ${nodeInfo.version}) y trae su única dependencia (js-yaml) vendorizada.`,
    ...nodeWarnings,
    "     Ojo con lo que esto NO verifica: si abrís tu editor desde el escritorio en vez de",
    "     una terminal, puede heredar un PATH mínimo sin el 'node' que maneja nvm/asdf. El",
    "     hook falla ahí y anda bien en la terminal. Desde acá no hay forma de ver el PATH",
    "     del harness.",
  ].join("\n");

  console.log(`
Listo. Próximos pasos:
${nodeStep}
  2. [recomendado] node .agent-security/test_policy_engine.js
${newFilesStep}
${hooksStepFull}
${ciStep}
  6. [opcional] Editar .agent-security/policy.yaml a gusto — es la única fuente de verdad para las reglas.

¿Alguno de estos pasos no queda claro o no sabés si te aplica? Ver
.agent-security/POST_INSTALL.md — explica cada uno en detalle: qué es, por
qué existe, y qué pasa concretamente si te lo salteás.

  7. [opcional] ¿Querés que el propio agente valide que los guardrails
     funcionan de verdad? Pasale el contenido de
     .agent-security/SELF_TEST_PROMPT.md en una sesión — va a intentar
     cada comando/ruta bloqueada con sus herramientas reales y reportar
     qué pasó, en vez de asumir que la política hace lo que dice.

Commiteá lo que se escribió: sin eso los guardrails los tenés sólo vos, y el
riesgo nunca fue "mi agente" sino "un agente". Y avisale al equipo que
'core.hooksPath' es config local de git, no un archivo — cada persona que clone
tiene que correr 'git config core.hooksPath .husky' una vez, o los hooks no le
corren y nada se lo dice. El detalle de qué commitear y qué queda local está en
.agent-security/README.md.

¿Y si molesta o no lo querés más? 'node .agent-security/toggle.js --disable'
lo apaga sin borrar nada, y 'node .agent-security/uninstall.js' lo saca del
todo. Los dos muestran el plan y piden confirmación antes de tocar algo.
`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
