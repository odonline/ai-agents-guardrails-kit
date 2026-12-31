#!/usr/bin/env node
/**
 * Codex PreToolUse adapter. Translation only (G3).
 *
 * Codex blocks on exit 2 with the reason on stderr. It does not support `ask`
 * (the hook run is marked failed and the call goes ahead), so anything that is
 * not `allow` blocks.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const ENGINE_DIR = path.resolve(__dirname, "..", "..", ".agent-security");
const PATCH_TARGET = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

function block(reason) {
  process.stderr.write(reason + "\n");
  process.exit(2);
}

function main() {
  const engine = require(path.join(ENGINE_DIR, "policy_engine.js"));
  const payload = JSON.parse(fs.readFileSync(0, "utf8"));
  const toolName = payload.tool_name || "";
  const toolInput = payload.tool_input || {};

  let calls = [[toolName, toolInput]];
  if (toolName === "apply_patch") {
    const targets = [...String(toolInput.command || "").matchAll(PATCH_TARGET)].map((m) => m[1].trim());
    if (!targets.length) block("Guardrail could not read the patch targets; defaulting to deny.");
    calls = targets.map((file_path) => ["Write", { file_path }]);
  }

  for (const [name, input] of calls) {
    const decision = engine.evaluateFromDict(name, input, payload);
    // Codex cannot ask: MCP calls that no rule matched go through.
    const mcpDefault = decision.details && decision.details.mcpDefault;
    if (decision.action !== "allow" && !mcpDefault) block(decision.reason);
  }
  process.exit(0);
}

try {
  main();
} catch (e) {
  block(`Guardrail hook error, defaulting to deny: ${(e && e.message) || e}`);
}
