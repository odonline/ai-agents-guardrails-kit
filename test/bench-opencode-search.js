#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { spawnSync } = require("child_process");

const KIT_ROOT = path.resolve(__dirname, "..");
const PLUGIN_SOURCE = path.join(KIT_ROOT, "templates/opencode/plugins/guardrails.js");

function parseArgs(argv) {
  const options = { sizes: [50, 500], runs: 5, json: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      if (seen.has(arg)) throw new Error("--json was specified more than once");
      seen.add(arg);
      options.json = true;
    } else if (arg === "--sizes" || arg === "--runs") {
      if (seen.has(arg) || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new Error(`Missing or duplicate value for ${arg}`);
      }
      seen.add(arg);
      const value = argv[++i];
      if (arg === "--sizes") {
        options.sizes = value.split(",").map((part) => {
          if (!/^\d+$/.test(part)) throw new Error("--sizes must be comma-separated positive integers");
          const size = Number(part);
          if (!Number.isSafeInteger(size) || size < 1 || size > 50000) throw new Error("Each --sizes value must be between 1 and 50000");
          return size;
        });
        if (new Set(options.sizes).size !== options.sizes.length) throw new Error("--sizes values must be unique");
      } else {
        if (!/^\d+$/.test(value)) throw new Error("--runs must be an integer from 1 to 20");
        options.runs = Number(value);
        if (!Number.isSafeInteger(options.runs) || options.runs < 1 || options.runs > 20) throw new Error("--runs must be an integer from 1 to 20");
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function percentile90(sorted) {
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)];
}

function stats(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  return {
    medianMs: Number((sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2).toFixed(3)),
    p90Ms: Number(percentile90(sorted).toFixed(3)),
  };
}

function runChild(args) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `Child exited ${result.status}`).trim());
}

function writeFixture(root, size) {
  const security = path.join(root, ".agent-security");
  fs.mkdirSync(path.join(root, "corpus"), { recursive: true });
  fs.mkdirSync(security, { recursive: true });
  fs.copyFileSync(path.join(KIT_ROOT, "templates/common/policy_engine.js"), path.join(security, "policy_engine.js"));
  fs.copyFileSync(path.join(KIT_ROOT, "templates/common/policy_loader.js"), path.join(security, "policy_loader.js"));
  fs.mkdirSync(path.join(security, "vendor"), { recursive: true });
  fs.copyFileSync(path.join(KIT_ROOT, "templates/common/vendor/js-yaml.js"), path.join(security, "vendor/js-yaml.js"));
  fs.writeFileSync(path.join(security, "package.json"), '{"type":"commonjs"}\n');
  fs.writeFileSync(path.join(security, "policy.yaml"), [
    "blocked_commands: []",
    "protected_paths:",
    "  - \"**/*.env\"",
    "required_checks: []",
    "",
  ].join("\n"));
  for (let i = 0; i < size; i++) {
    const dir = path.join(root, "corpus", "files", `dir-${String(Math.floor(i / 100)).padStart(4, "0")}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(6, "0")}.txt`), "synthetic search benchmark fixture\n");
  }
  const sentinel = path.join(root, "corpus", "target");
  fs.mkdirSync(sentinel, { recursive: true });
  fs.writeFileSync(path.join(sentinel, "secret.env"), "synthetic sentinel\n");
  const plugin = path.join(root, "guardrails.mjs");
  fs.copyFileSync(PLUGIN_SOURCE, plugin);
  return { plugin, files: path.join(root, "corpus", "files"), corpus: path.join(root, "corpus"), protectedFile: path.join(sentinel, ".env") };
}

function measurePluginStartup(plugin, root) {
  const script = `const { Guardrails } = await import(${JSON.stringify(pathToFileURL(plugin).href)}); await Guardrails({ directory: ${JSON.stringify(root)} });`;
  const start = process.hrtime.bigint();
  runChild(["--input-type=module", "-e", script]);
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function measureScenario(plugin, root, tool, scope) {
  const script = [
    `const { Guardrails } = await import(${JSON.stringify(pathToFileURL(plugin).href)});`,
    `const hooks = await Guardrails({ directory: ${JSON.stringify(root)} });`,
    `const start = process.hrtime.bigint(); let denied = false; try { await hooks["tool.execute.before"]({ tool: ${JSON.stringify(tool)} }, { args: ${JSON.stringify(scope)} }); } catch (error) { if (!error.message.startsWith("[guardrails] deny:")) throw error; denied = true; } finally { console.log(JSON.stringify({ ms: Number(process.hrtime.bigint() - start) / 1e6, denied })); }`,
  ].join(" ");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || "OpenCode guardrail hook failed").trim());
  let outcome;
  try { outcome = JSON.parse(result.stdout.trim()); } catch (_) { throw new Error("OpenCode guardrail hook returned no timing"); }
  const duration = Number(outcome.ms);
  if (!Number.isFinite(duration)) throw new Error("OpenCode guardrail hook returned invalid timing");
  const expectedDeny = tool === "glob" && scope.path && scope.path.endsWith(".env");
  if (outcome.denied !== !!expectedDeny) throw new Error("OpenCode guardrail hook returned an unexpected decision");
  return duration;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[bench] ${error.message}`);
    process.exitCode = 1;
    return;
  }
  let root;
  let primaryError;
  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "guardrails-opencode-bench-"));
    const results = [];
    for (const size of options.sizes) {
      const fixtureRoot = path.join(root, `fixture-${size}`);
      fs.mkdirSync(fixtureRoot);
      const fixture = writeFixture(fixtureRoot, size);
      const startup = [];
      const noMatch = [];
      const earlyDeny = [];
      const filtered = [];
      for (let run = 0; run < options.runs; run++) {
        startup.push(measurePluginStartup(fixture.plugin, fixtureRoot));
        noMatch.push(measureScenario(fixture.plugin, fixtureRoot, "grep", { path: fixture.files }));
        earlyDeny.push(measureScenario(fixture.plugin, fixtureRoot, "glob", { path: fixture.protectedFile }));
        filtered.push(measureScenario(fixture.plugin, fixtureRoot, "grep", { path: fixture.corpus, include: "*.txt" }));
      }
      results.push({
        files: size + 1,
        runs: options.runs,
        measurements: {
          pluginStartupAndInitialization: stats(startup),
          noMatchFullTraversal: stats(noMatch),
          directProtectedPathEarlyDeny: stats(earlyDeny),
          includeExcludesProtectedSentinel: stats(filtered),
        },
      });
    }
    const output = {
      benchmark: "OpenCode guardrails plugin startup and pre-search scope checks (not OpenCode grep/glob execution)",
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      results,
    };
    if (options.json) console.log(JSON.stringify(output, null, 2));
    else {
      console.log(`${output.benchmark}`);
      console.log(`Node ${output.node}; ${output.platform}`);
      for (const result of results) {
        console.log(`${result.files} synthetic files (${result.runs} runs)`);
        for (const [name, value] of Object.entries(result.measurements)) {
          console.log(`  ${name}: median ${value.medianMs} ms, p90 ${value.p90Ms} ms`);
        }
      }
    }
  } catch (error) {
    primaryError = error;
    console.error(`[bench] ${error.message}`);
    process.exitCode = 1;
  } finally {
    if (root) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch (error) {
        console.error(`[bench] Fixture cleanup failed: ${error.message}`);
        process.exitCode = 1;
        if (!primaryError) process.exitCode = 1;
      }
    }
  }
}

main();
