import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extractUserRequestText, isCompactCommandText } from "./auto-compact.mjs";
import { HANDOFF_GUIDANCE, parseNooaSlashCommand, quoteHistory } from "./context-prompts.mjs";
import { parseTranscriptSteps } from "./transcript-parser.mjs";

/**
 * Zero-inference offline recovery pack generator:
 * Synthesizes historical LSM SQLite archives + recent transcript goals & touched files
 * so Sidecar UI or human handoff never depends on an unresponsive/degraded model.
 */
function findGitRootForPath(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return null;
  let dir = filePath;
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      dir = path.dirname(dir);
    }
  } catch {
    dir = path.dirname(dir);
  }
  const fsRoot = path.parse(dir).root;
  for (let i = 0; i < 10; i++) {
    if (!dir || dir === fsRoot || dir === ".") return null;
    try {
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
    } catch {
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function collectSingleRepoGitStatus(candidatePaths) {
  const roots = new Set();
  for (const p of candidatePaths) {
    const root = findGitRootForPath(p);
    if (root) roots.add(root);
    if (roots.size > 1) return null;
  }
  if (roots.size !== 1) return null;
  const repoRoot = Array.from(roots)[0];
  try {
    const raw = execFileSync(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", repoRoot, "status", "--short", "--branch"],
      {
        timeout: 150,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }
    );
    const outLines = raw
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (outLines.length === 0) return null;
    return {
      repoRoot,
      lines: outLines.slice(0, 25),
      truncated: outLines.length > 25
    };
  } catch {
    return null;
  }
}

function extractFailureSnippet(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  const lines = text
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !/^Command exited with code \d+\.?$/i.test(line) && !/^Command output:?$/i.test(line));
  if (lines.length === 0) return "";
  const preferred =
    lines.find((line) => /\b(error|fail|failed|exception|assert|assertionerror|typeerror|syntaxerror)\b|[✗✖]/i.test(line)) ||
    lines[0];
  return preferred.length > 120 ? `${preferred.slice(0, 117)}...` : preferred;
}

function summarizeCommandResult(step) {
  const toolName = String(step.toolName || "");
  const text = String(step.fullText || step.preview || "");
  if (!text) return null;

  if (/run_command/i.test(toolName)) {
    const exitMatch = text.match(/Command exited with code (\d+)/);
    const isPass = exitMatch?.[1] === "0";
    const status = exitMatch ? (isPass ? "PASS (exit 0)" : `FAIL (exit ${exitMatch[1]})`) : null;
    if (!status) return null;
    const snippet = isPass ? "" : extractFailureSnippet(text);
    return `${step.label || toolName} -> ${status}${snippet ? `: ${snippet}` : ""}`;
  }
  if (/run_checks/i.test(toolName)) {
    const passCount = (text.match(/\bPASS\b/g) || []).length;
    const failCount = (text.match(/\bFAIL\b/g) || []).length;
    if (passCount === 0 && failCount === 0) return null;
    const snippet = failCount > 0 ? extractFailureSnippet(text) : "";
    return `${step.label || toolName} -> ${failCount > 0 ? `FAIL (${failCount} failed, ${passCount} passed)${snippet ? `: ${snippet}` : ""}` : `PASS (${passCount} checks)`}`;
  }
  if (/apply_edits/i.test(toolName)) {
    const verifyMatch = text.match(/Verify \[(PASS|FAIL)[^\]]*\]/);
    if (!verifyMatch) return null;
    const isFail = /FAIL/i.test(verifyMatch[1]);
    const snippet = isFail ? extractFailureSnippet(text) : "";
    return `${step.label || toolName} -> ${verifyMatch[0]}${snippet ? `: ${snippet}` : ""}`;
  }
  return null;
}

function isAuthoredCheckpoint(cp) {
  const inv = cp?.payload?.verified_invariants;
  return Array.isArray(inv) && inv.some((item) => typeof item === "string" && item.trim().length > 0);
}

export function buildRecoveryPackMarkdown({
  conversationId,
  transcriptPath,
  archives = [],
  latestCheckpoint = null,
  activeTokens = 0,
  reason = "zero-inference recovery pack",
  includeGitStatus = true
} = {}) {
  const parsed = transcriptPath ? parseTranscriptSteps(transcriptPath) : { found: false, steps: [], turns: [] };
  const userRequests = [];
  const assistantConclusions = [];
  const modifiedFiles = new Set();
  const inspectedFiles = new Set();
  const commandResults = [];

  if (parsed.found) {
    let taskTurn = true;
    for (const s of parsed.steps) {
      if (s.category === "user_inputs") {
        const raw = s.fullText;
        taskTurn = !isCompactCommandText(raw) && !parseNooaSlashCommand(raw);
        const text = taskTurn ? extractUserRequestText(raw) : "";
        if (text) userRequests.push({ text, line: s.rowSeq + 1 });
        continue;
      }
      if (!taskTurn) continue;
      if (s.category === "thinking_model" && s.responseText) {
        const cleaned = s.responseText.replace(/\s+/g, " ").trim();
        if (cleaned.length >= 12) {
          assistantConclusions.push({ text: cleaned.slice(0, 420), line: s.rowSeq + 1 });
        }
      }
      if (Array.isArray(s.editedPaths) && s.editedPaths.length > 0) {
        for (const ep of s.editedPaths) {
          modifiedFiles.add(ep);
        }
      } else if (s.category === "tool_outputs" && s.label && /edit|write|apply/i.test(s.toolName || "")) {
        modifiedFiles.add(s.label.slice(0, 120));
      }
      if (s.targetPath) {
        inspectedFiles.add(s.targetPath);
      }
      if (s.category === "tool_outputs") {
        const cmdSummary = summarizeCommandResult(s);
        if (cmdSummary) commandResults.push(`- ${cmdSummary} (transcript line ${s.rowSeq + 1})`);
      }
    }
  }

  for (const mf of modifiedFiles) {
    inspectedFiles.delete(mf);
  }

  const lines = [
    `# NOOA Context Zero-Inference Recovery Pack`,
    ``,
    HANDOFF_GUIDANCE,
    ``,
    `- **Source Conversation**: ${JSON.stringify(conversationId || "unknown")}`,
    `- **Generated At**: ${new Date().toISOString()}`,
    `- **Active Context Snapshot**: ${Number(activeTokens || 0).toLocaleString()} tokens`,
    `- **Trigger Reason**: ${reason}`
  ];

  if (parsed.found) lines.push(`- **Source Transcript**: ${JSON.stringify(parsed.fullPath)}`);

  const recentRequests = userRequests.slice(-3);
  const omittedRequests = Math.max(0, userRequests.length - recentRequests.length);
  const hasTruncatedRequest = recentRequests.some(({ text }) => text.length > 1200);
  if (recentRequests.length > 0) {
    lines.push(``, `## Recent User Requests`);
    if (omittedRequests > 0 || hasTruncatedRequest) {
      const scopeNote = omittedRequests > 0
        ? `${omittedRequests} earlier user request(s) omitted${hasTruncatedRequest ? " and some excerpts truncated" : ""}`
        : "Some user request excerpts are truncated";
      lines.push(`- Note: ${scopeNote}. Omitted or truncated user text may contain binding constraints; inspect Source Transcript before consequential actions, or confirm with the user if unavailable.`);
    }
    for (const { text, line } of recentRequests) {
      lines.push(``, `Transcript line ${line}${text.length > 1200 ? " (excerpt; see source for the rest)" : ""}:`, quoteHistory(text.slice(0, 1200)));
    }
  }

  if (isAuthoredCheckpoint(latestCheckpoint)) {
    const cpMeta = latestCheckpoint.createdAt ? `, ${latestCheckpoint.createdAt}` : "";
    lines.push(
      ``,
      `## Latest Saved Checkpoint (#${latestCheckpoint.id}) — historical model-authored${cpMeta}`,
      quoteHistory(`- **Goal**: ${latestCheckpoint.goal}`)
    );
    const inv = latestCheckpoint.payload?.verified_invariants || [];
    for (const item of inv.slice(0, 8)) {
      lines.push(quoteHistory(`- Invariant: ${item}`));
    }
    const ruledOut = latestCheckpoint.payload?.ruled_out || [];
    for (const item of ruledOut.slice(0, 8)) {
      lines.push(quoteHistory(`- Ruled Out: ${item}`));
    }
    const cpFiles = Array.isArray(latestCheckpoint.payload?.changed_files) ? latestCheckpoint.payload.changed_files : [];
    for (const item of cpFiles.slice(0, 15)) {
      lines.push(quoteHistory(`- Changed File: ${JSON.stringify(item)}`));
    }
    if (latestCheckpoint.payload?.next_action) {
      lines.push(quoteHistory(`- **Next Action**: ${latestCheckpoint.payload.next_action}`));
    }
  }

  if (archives.length > 0) {
    lines.push(``, `## Persisted Phase Archives (LSM High-Recall Ledger)`);
    for (const a of archives) {
      const pointers = Array.isArray(a.rawPointers) && a.rawPointers.length > 0
        ? `\n- Raw Pointers: ${a.rawPointers.map((p) => JSON.stringify(p)).join(", ")}`
        : "";
      lines.push(``, quoteHistory(`### ${a.tag} (${a.scope}, ${a.createdAt})\n${a.summary}${pointers}`));
    }
  }

  const modifiedArr = Array.from(modifiedFiles).slice(-15);
  if (modifiedArr.length > 0) {
    lines.push(``, `## Modified Files (from edit tool calls; verify with git status)`);
    lines.push(quoteHistory(modifiedArr.map((f) => `- ${JSON.stringify(f)}`).join("\n")));
  }

  const inspectedArr = Array.from(inspectedFiles).slice(-10);
  if (inspectedArr.length > 0) {
    lines.push(``, `## Recently Inspected Files`);
    lines.push(quoteHistory(inspectedArr.map((f) => `- ${JSON.stringify(f)}`).join("\n")));
  }

  const recentCmds = commandResults.slice(-3);
  const omittedCmds = Math.max(0, commandResults.length - recentCmds.length);
  if (recentCmds.length > 0) {
    lines.push(``, `## Recent Command & Verification Results`);
    if (omittedCmds > 0) {
      lines.push(`- Note: ${omittedCmds} earlier command result(s) omitted; inspect Source Transcript before re-running commands.`);
    }
    lines.push(quoteHistory(recentCmds.join("\n")));
  }

  if (includeGitStatus) {
    const gitCandidates = modifiedArr.length > 0 ? modifiedArr : inspectedArr;
    const gitStatus = collectSingleRepoGitStatus(gitCandidates);
    if (gitStatus) {
      lines.push(``, `## Workspace Git Status (\`${gitStatus.repoRoot}\`)`, "```text");
      for (const gl of gitStatus.lines) {
        lines.push(gl);
      }
      if (gitStatus.truncated) {
        lines.push(`... (truncated)`);
      }
      lines.push("```");
    }
  }

  const recentConclusions = assistantConclusions.slice(-2);
  if (recentConclusions.length > 0) {
    lines.push(``, `## Recent Assistant Statements (not independently verified)`);
    for (const { text, line } of recentConclusions) {
      lines.push(``, `Transcript line ${line}:`, quoteHistory(text));
    }
  }
  return lines.join("\n");
}
