import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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
    const raw = execFileSync("git", ["-C", repoRoot, "status", "--short", "--branch"], {
      timeout: 150,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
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

function summarizeCommandResult(step) {
  const toolName = String(step.toolName || "");
  const text = String(step.fullText || step.preview || "");
  if (!text) return null;

  if (/run_command/i.test(toolName)) {
    const exitMatch = text.match(/Command exited with code (\d+)/);
    const status = exitMatch ? (exitMatch[1] === "0" ? "PASS (exit 0)" : `FAIL (exit ${exitMatch[1]})`) : null;
    if (!status) return null;
    return `${step.label || toolName} -> ${status}`;
  }
  if (/run_checks/i.test(toolName)) {
    const passCount = (text.match(/\bPASS\b/g) || []).length;
    const failCount = (text.match(/\bFAIL\b/g) || []).length;
    if (passCount === 0 && failCount === 0) return null;
    return `${step.label || toolName} -> ${failCount > 0 ? `FAIL (${failCount} failed, ${passCount} passed)` : `PASS (${passCount} checks)`}`;
  }
  if (/apply_edits/i.test(toolName)) {
    const verifyMatch = text.match(/Verify \[(PASS|FAIL)[^\]]*\]/);
    if (!verifyMatch) return null;
    return `${step.label || toolName} -> ${verifyMatch[0]}`;
  }
  return null;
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
  const userGoals = [];
  const assistantConclusions = [];
  const modifiedFiles = new Set();
  const inspectedFiles = new Set();
  const commandResults = [];

  if (parsed.found) {
    for (const s of parsed.steps) {
      if (s.category === "user_inputs" && s.preview) {
        userGoals.push(s.preview.slice(0, 200));
      }
      if (s.category === "thinking_model" && s.responseText) {
        const cleaned = s.responseText.replace(/\s+/g, " ").trim();
        if (cleaned.length >= 12) {
          assistantConclusions.push(cleaned.slice(0, 420));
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
        if (cmdSummary) commandResults.push(cmdSummary);
      }
    }
  }

  for (const mf of modifiedFiles) {
    inspectedFiles.delete(mf);
  }

  const lines = [
    `# NOOA Context Zero-Inference Recovery Pack`,
    ``,
    `- **Source Conversation**: \`${conversationId || "unknown"}\``,
    `- **Generated At**: ${new Date().toISOString()}`,
    `- **Active Context Snapshot**: ${Number(activeTokens || 0).toLocaleString()} tokens`,
    `- **Trigger Reason**: ${reason}`
  ];

  const recentGoals = userGoals.slice(-3);
  if (recentGoals.length > 0) {
    lines.push(``, `## Recent User Requests`);
    for (const g of recentGoals) {
      lines.push(`- ${g}`);
    }
  }

  const recentConclusions = assistantConclusions.slice(-2);
  if (recentConclusions.length > 0) {
    lines.push(``, `## Latest Assistant Conclusions`);
    for (const c of recentConclusions) {
      lines.push(`- ${c}`);
    }
  }

  if (latestCheckpoint) {
    lines.push(
      ``,
      `## Latest Saved Checkpoint (#${latestCheckpoint.id})`,
      `- **Goal**: ${latestCheckpoint.goal}`
    );
    const inv = latestCheckpoint.payload?.verified_invariants || [];
    for (const item of inv.slice(0, 8)) {
      lines.push(`- Invariant: ${item}`);
    }
    const ruledOut = latestCheckpoint.payload?.ruled_out || [];
    for (const item of ruledOut.slice(0, 8)) {
      lines.push(`- Ruled Out: ${item}`);
    }
    if (latestCheckpoint.payload?.next_action) {
      lines.push(`- **Next Action**: ${latestCheckpoint.payload.next_action}`);
    }
  }

  if (archives.length > 0) {
    lines.push(``, `## Persisted Phase Archives (LSM High-Recall Ledger)`);
    for (const a of archives) {
      lines.push(`### \`${a.tag}\` (${a.scope}, ${a.createdAt})`, a.summary);
      if (Array.isArray(a.rawPointers) && a.rawPointers.length > 0) {
        lines.push(`- Raw Pointers: ${a.rawPointers.map((p) => `\`${p}\``).join(", ")}`);
      }
    }
  }

  const modifiedArr = Array.from(modifiedFiles).slice(-15);
  if (modifiedArr.length > 0) {
    lines.push(``, `## Modified Files`);
    for (const f of modifiedArr) {
      lines.push(`- \`${f}\``);
    }
  }

  const inspectedArr = Array.from(inspectedFiles).slice(-10);
  if (inspectedArr.length > 0) {
    lines.push(``, `## Recently Inspected Files`);
    for (const f of inspectedArr) {
      lines.push(`- \`${f}\``);
    }
  }

  const recentCmds = commandResults.slice(-3);
  if (recentCmds.length > 0) {
    lines.push(``, `## Recent Command & Verification Results`);
    for (const c of recentCmds) {
      lines.push(`- ${c}`);
    }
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

  lines.push(
    ``,
    `## Handoff Instruction`,
    `Continue seamlessly from the verified state above. Retrieve any omitted raw details via \`nooa_retrieve(all_sessions=true)\` instead of re-reading unchanged files.`
  );
  return lines.join("\n");
}
