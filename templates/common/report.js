#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { loadPolicy } = require("./policy_loader.js");

const ACTIONS = new Set(["allow", "ask", "deny"]);
const SECURITY_DIR = __dirname;
const POLICY_PATH = path.join(SECURITY_DIR, "policy.yaml");
const AUDIT_PATH = path.join(SECURITY_DIR, "audit.log");

function fail(message) {
  console.error(`[report] ${message}`);
  process.exitCode = 1;
}

function emptyCounts() {
  return Object.create(null);
}

function increment(counts, key) {
  counts[key] = (counts[key] || 0) + 1;
}

function main(argv) {
  if (argv.some((arg) => arg !== "--json") || argv.filter((arg) => arg === "--json").length > 1) {
    fail("Uso: node .agent-security/report.js [--json]");
    return;
  }

  let policy;
  try {
    policy = loadPolicy(POLICY_PATH);
  } catch (error) {
    fail(`No pude leer una policy válida: ${error.message}`);
    return;
  }

  const report = {
    schemaVersion: 1,
    note: "El audit.log local es evidencia parcial de esta máquina; no observar una regla no demuestra que sea innecesaria.",
    missingLog: !fs.existsSync(AUDIT_PATH),
    invalidLines: 0,
    events: 0,
    byAction: emptyCounts(),
    byTool: emptyCounts(),
    ruleHits: emptyCounts(),
    unobservedRules: [],
    ignoreFileHits: emptyCounts(),
    otherHits: 0,
  };
  const configuredRules = [];
  (policy.blocked_commands || []).forEach((rule, index) => configuredRules.push({
    label: `blocked_commands[${index}]`, pattern: rule.pattern,
  }));
  (policy.protected_paths || []).forEach((pattern, index) => configuredRules.push({
    label: `protected_paths[${index}]`, pattern,
  }));

  if (!report.missingLog) {
    let input;
    try {
      input = fs.createReadStream(AUDIT_PATH, { encoding: "utf8" });
    } catch (error) {
      fail(`No pude leer audit.log: ${error.message}`);
      return;
    }
    let pending = "";
    let readError = null;
    input.on("data", (chunk) => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        consume(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
    });
    input.on("error", (error) => {
      readError = error;
      if (readError) fail(`No pude leer audit.log: ${readError.message}`);
    });
    input.on("end", () => {
      if (pending.length) consume(pending);
      if (readError) return;
      finish();
    });
  } else {
    finish();
  }

  function consume(line) {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch (_) {
      report.invalidLines++;
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event) ||
        !ACTIONS.has(event.action) || typeof event.tool_name !== "string" ||
        !event.tool_name || !(event.matched_rule === undefined || event.matched_rule === null || typeof event.matched_rule === "string")) {
      report.invalidLines++;
      return;
    }
    report.events++;
    increment(report.byAction, event.action);
    increment(report.byTool, event.tool_name);
    if (!event.matched_rule) return;

    const matched = event.matched_rule;
    const commandRule = configuredRules.find((candidate) =>
      candidate.label.startsWith("blocked_commands[") && candidate.pattern === matched);
    const policyMatch = matched.match(/^policy\.yaml pattern '([\s\S]*)'$/);
    const rule = commandRule || (policyMatch && configuredRules.find((candidate) =>
      candidate.label.startsWith("protected_paths[") && candidate.pattern === policyMatch[1]));
    if (rule) {
      increment(report.ruleHits, rule.label);
      return;
    }
    const ignoreName = matched.match(/^'([^']+ignore)' pattern '/i);
    if (ignoreName) {
      increment(report.ignoreFileHits, path.basename(ignoreName[1]));
      return;
    }
    report.otherHits++;
  }

  function finish() {
    report.unobservedRules = configuredRules
      .filter((rule) => !report.ruleHits[rule.label])
      .map((rule) => rule.label);
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }
    if (report.missingLog) console.log("No existe audit.log; se informa cero eventos.");
    console.log(`Eventos válidos: ${report.events}`);
    console.log(`Líneas inválidas omitidas: ${report.invalidLines}`);
    console.log(`Por acción: ${JSON.stringify(report.byAction)}`);
    console.log(`Por herramienta: ${JSON.stringify(report.byTool)}`);
    console.log(`Hits de reglas: ${JSON.stringify(report.ruleHits)}`);
    console.log(`Hits de ignore files: ${JSON.stringify(report.ignoreFileHits)}`);
    console.log(`Otros matches: ${report.otherHits}`);
    console.log(`Reglas no observadas en el log disponible: ${report.unobservedRules.join(", ") || "ninguna"}`);
    console.log(report.note);
  }
}

main(process.argv.slice(2));
