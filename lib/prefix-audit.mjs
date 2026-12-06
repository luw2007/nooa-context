import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CACHE_TTL_MS = 30000;
let cachedScan = null;

function estTokensCjkAware(text) {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  const other = text.length - cjk;
  return Math.max(1, Math.round(cjk * 0.75 + other * 0.28));
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function discoverSkillFiles(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const found = [];
  const seenDirs = new Set();

  function scan(curDir, depth) {
    const realDir = safeRealpath(curDir);
    if (seenDirs.has(realDir)) return;
    seenDirs.add(realDir);

    const directSkill = path.join(curDir, "SKILL.md");
    try {
      if (fs.existsSync(directSkill) && fs.statSync(directSkill).isFile()) {
        found.push(directSkill);
        return;
      }
    } catch {
      return;
    }

    if (depth >= 2) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }

    for (const ent of entries) {
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const full = path.join(curDir, ent.name);
      try {
        if (fs.statSync(full).isDirectory()) {
          scan(full, depth + 1);
        }
      } catch {}
    }
  }

  scan(rootDir, 0);
  return found;
}

function listPluginSubdirs(pluginsDir, subName) {
  const out = [];
  if (!pluginsDir || !fs.existsSync(pluginsDir)) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(pluginsDir).sort();
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const target = path.join(pluginsDir, name, subName);
    try {
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        out.push({ pluginName: name, dir: target });
      }
    } catch {}
  }
  return out;
}

function scanLocalPrefixAssets({ geminiHome, agentsHome, homeDir, workspaceDir }) {
  const rulePaths = [
    path.join(homeDir, "AGENTS.md"),
    path.join(geminiHome, "GEMINI.md")
  ];
  if (workspaceDir) {
    rulePaths.push(path.join(workspaceDir, "AGENTS.md"), path.join(workspaceDir, "GEMINI.md"));
  }
  const pluginsDir = path.join(geminiHome, "config", "plugins");
  for (const { dir } of listPluginSubdirs(pluginsDir, "rules")) {
    try {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
      for (const f of files) {
        rulePaths.push(path.join(dir, f));
      }
    } catch {}
  }

  const seenRules = new Set();
  const ruleItems = [];
  let rulesTokens = 0;
  for (const rp of rulePaths) {
    try {
      if (!fs.existsSync(rp) || !fs.statSync(rp).isFile()) continue;
      const real = safeRealpath(rp);
      if (seenRules.has(real)) continue;
      seenRules.add(real);
      const txt = fs.readFileSync(rp, "utf8");
      const tok = estTokensCjkAware(txt);
      rulesTokens += tok;
      const relLabel = rp.startsWith(pluginsDir)
        ? `plugin:${path.relative(pluginsDir, rp)}`
        : path.basename(rp);
      ruleItems.push({ label: relLabel, path: rp, tokens: tok });
    } catch {}
  }

  const skillRoots = [];
  if (workspaceDir) {
    skillRoots.push({ label: "workspace:.agents/skills", dir: path.join(workspaceDir, ".agents", "skills") });
  }
  skillRoots.push(
    { label: "global:~/.agents/skills", dir: path.join(agentsHome, "skills") },
    { label: "global:~/.gemini/skills", dir: path.join(geminiHome, "skills") },
    { label: "global:~/.gemini/config/skills", dir: path.join(geminiHome, "config", "skills") },
    { label: "cli:~/.gemini/antigravity-cli/skills", dir: path.join(geminiHome, "antigravity-cli", "skills") }
  );
  for (const { pluginName, dir } of listPluginSubdirs(pluginsDir, "skills")) {
    skillRoots.push({ label: `plugin:${pluginName}`, dir });
  }

  const seenSkillNames = new Set();
  const skillItems = [];
  let duplicateSkillsCount = 0;
  let skillsTokens = 0;

  for (const root of skillRoots) {
    const files = discoverSkillFiles(root.dir);
    for (const md of files) {
      let txt = "";
      try {
        txt = fs.readFileSync(md, "utf8");
      } catch {
        continue;
      }
      const fmMatch = txt.match(/^---\s*\n([\s\S]*?)\n---/);
      const fm = fmMatch ? fmMatch[1] : txt.slice(0, 400);
      const nameMatch = fm.match(/^name:\s*(.+)$/m);
      const name = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : path.basename(path.dirname(md));
      const descMatch = fm.match(/(?:^|\n)description:\s*([\s\S]*?)(?=\n[a-zA-Z0-9_-]+:|$)/);
      const desc = descMatch ? descMatch[1].replace(/\s+/g, " ").trim() : "";
      const entry = `- ${name} (${md}): ${desc}`;
      const tok = estTokensCjkAware(entry);

      if (seenSkillNames.has(name)) {
        duplicateSkillsCount += 1;
      } else {
        seenSkillNames.add(name);
        skillsTokens += tok;
        skillItems.push({ name, source: root.label, tokens: tok });
      }
    }
  }

  return {
    rulesTokens,
    rulesCount: ruleItems.length,
    topRules: ruleItems.sort((a, b) => b.tokens - a.tokens).slice(0, 4),
    skillsTokens,
    uniqueSkills: skillItems.length,
    duplicateSkillsCount,
    topSkills: skillItems.sort((a, b) => b.tokens - a.tokens).slice(0, 4)
  };
}

/**
 * Lightweight read-only attribution of user-controllable static prefix components
 * (Rules + Skills frontmatter) subtracted from the measured Turn-1 total static prefix.
 */
export function estimateLocalPrefixBreakdown({
  totalPrefixTokens = 0,
  geminiHome = process.env.AGY_HOME || path.join(os.homedir(), ".gemini"),
  agentsHome = process.env.AGY_AGENTS_HOME || path.join(os.homedir(), ".agents"),
  homeDir = os.homedir(),
  workspaceDir = null,
  bypassCache = false
} = {}) {
  const cacheKey = `${geminiHome}|${agentsHome}|${homeDir}|${workspaceDir || ""}`;
  const now = Date.now();
  let scanned;
  if (!bypassCache && cachedScan && cachedScan.key === cacheKey && now - cachedScan.ts < CACHE_TTL_MS) {
    scanned = cachedScan.value;
  } else {
    scanned = scanLocalPrefixAssets({ geminiHome, agentsHome, homeDir, workspaceDir });
    if (!bypassCache) {
      cachedScan = { key: cacheKey, ts: now, value: scanned };
    }
  }

  const total = Math.max(0, Number(totalPrefixTokens) || 0);
  const userControllableTokens = scanned.rulesTokens + scanned.skillsTokens;
  const platformResidualTokens = Math.max(0, total - userControllableTokens);

  return {
    totalPrefixTokens: total,
    rulesTokens: scanned.rulesTokens,
    rulesCount: scanned.rulesCount,
    topRules: scanned.topRules,
    skillsTokens: scanned.skillsTokens,
    uniqueSkills: scanned.uniqueSkills,
    duplicateSkillsCount: scanned.duplicateSkillsCount,
    topSkills: scanned.topSkills,
    userControllableTokens,
    platformResidualTokens
  };
}
