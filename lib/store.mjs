import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const PLUGIN_MANIFEST_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugin.json");

function getKnownPluginDataDirs() {
  const names = new Set();
  try {
    const manifest = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_PATH, "utf8"));
    if (typeof manifest?.name === "string" && manifest.name.trim()) {
      names.add(manifest.name.trim());
    }
  } catch {}
  names.add("agy-powertools-mods-nooa-context");
  names.add("nooa-context");
  return [...names];
}

/**
 * Resolve the SQLite database path for NOOA Context.
 */
export function getDefaultDbPath() {
  if (process.env.NOOA_CTX_DB_PATH && process.env.NOOA_CTX_DB_PATH.trim()) {
    return process.env.NOOA_CTX_DB_PATH.trim();
  }
  const allowedDirs = getKnownPluginDataDirs();
  if (
    process.env.PLUGIN_DATA &&
    process.env.PLUGIN_DATA.trim() &&
    allowedDirs.includes(path.basename(process.env.PLUGIN_DATA.trim()))
  ) {
    return path.join(process.env.PLUGIN_DATA.trim(), "nooa-context.db");
  }
  for (const product of ["antigravity", "antigravity-ide", "antigravity-cli"]) {
    for (const dirName of allowedDirs) {
      const candidate = path.join(os.homedir(), ".gemini", product, "plugin_data", dirName, "nooa-context.db");
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return path.join(os.homedir(), ".nooa-context", "nooa-context.db");
}

function sanitizeFtsTokens(query) {
  if (typeof query !== "string") return [];
  const rawTokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^():-]/g, " ").trim())
    .filter((t) => t.length > 0);
  const out = [];
  for (const chunk of rawTokens) {
    for (const part of chunk.split(/\s+/)) {
      if (part) out.push(`"${part}"`);
    }
  }
  return out;
}

/**
 * Zero-dependency SQLite store backed by node:sqlite for watermarks,
 * FTS5-indexed milestone archives, and structured checkpoints.
 */
export class NooaContextStore {
  constructor(dbPath = getDefaultDbPath(), options = {}) {
    this.dbPath = dbPath;
    this.db = null;
    this.disableFts = Boolean(options.disableFts);
    this.ftsEnabled = false;
  }

  open() {
    if (this.db) return this.db;
    if (this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA busy_timeout = 3000;");
      this.db = db;
      this.initSchema();
      return this.db;
    } catch (err) {
      this.db = null;
      try {
        db.close();
      } catch {}
      throw err;
    }
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS watermarks (
        conversation_id TEXT PRIMARY KEY,
        last_tier INTEGER NOT NULL DEFAULT 0,
        last_active_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS signal_state (
        conversation_id TEXT PRIMARY KEY,
        last_anchor_var_tokens INTEGER NOT NULL DEFAULT 0,
        last_signal_kind TEXT,
        last_signal_signature TEXT,
        injected_at_turn INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        acknowledged INTEGER NOT NULL DEFAULT 1,
        total_signals_sent INTEGER NOT NULL DEFAULT 0,
        total_signals_acked INTEGER NOT NULL DEFAULT 0,
        consecutive_unacked INTEGER NOT NULL DEFAULT 0,
        recovery_pack_path TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS archives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'milestone',
        summary TEXT NOT NULL,
        raw_pointers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(conversation_id, tag)
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        file_path TEXT,
        relay_conversation_id TEXT,
        created_at TEXT NOT NULL
      );
    `);

    if (this.disableFts) {
      this.ftsEnabled = false;
      return;
    }

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS archives_fts USING fts5(
          archive_id UNINDEXED,
          conversation_id UNINDEXED,
          tag,
          scope,
          summary,
          raw_pointers,
          tokenize='porter unicode61'
        );
      `);
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }
  }

  getWatermark(conversationId) {
    this.open();
    const row = this.db
      .prepare("SELECT conversation_id, last_tier, last_active_tokens, updated_at FROM watermarks WHERE conversation_id = ?")
      .get(conversationId);
    if (!row) {
      return {
        conversationId,
        lastTier: 0,
        lastActiveTokens: 0,
        updatedAt: null
      };
    }
    return {
      conversationId: row.conversation_id,
      lastTier: Number(row.last_tier) || 0,
      lastActiveTokens: Number(row.last_active_tokens) || 0,
      updatedAt: row.updated_at
    };
  }

  setWatermark(conversationId, lastTier, lastActiveTokens) {
    this.open();
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO watermarks (conversation_id, last_tier, last_active_tokens, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          last_tier = excluded.last_tier,
          last_active_tokens = excluded.last_active_tokens,
          updated_at = excluded.updated_at
      `)
      .run(conversationId, Number(lastTier) || 0, Number(lastActiveTokens) || 0, now);
    return this.getWatermark(conversationId);
  }

  getSignalState(conversationId) {
    this.open();
    const cid = conversationId || "default";
    const row = this.db.prepare("SELECT * FROM signal_state WHERE conversation_id = ?").get(cid);
    if (!row) {
      return {
        conversationId: cid,
        lastAnchorVarTokens: 0,
        lastSignalKind: null,
        lastSignalSignature: null,
        injectedAtTurn: 0,
        retryCount: 0,
        acknowledged: true,
        totalSignalsSent: 0,
        totalSignalsAcked: 0,
        consecutiveUnacked: 0,
        recoveryPackPath: null,
        updatedAt: null
      };
    }
    return this._formatSignalStateRow(row);
  }

  recordSignalSent({ conversationId, kind, signature, turnIndex, isRetry = false, recoveryPackPath = null }) {
    this.open();
    const cid = conversationId || "default";
    const prev = this.getSignalState(cid);
    const now = new Date().toISOString();
    const nextRetry = isRetry ? prev.retryCount + 1 : 0;
    const nextSent = prev.totalSignalsSent + 1;
    const nextUnacked = prev.acknowledged ? 1 : prev.consecutiveUnacked + 1;
    const nextPackPath = recoveryPackPath ?? prev.recoveryPackPath;

    this.db
      .prepare(`
        INSERT INTO signal_state (
          conversation_id, last_anchor_var_tokens, last_signal_kind, last_signal_signature,
          injected_at_turn, retry_count, acknowledged, total_signals_sent, total_signals_acked,
          consecutive_unacked, recovery_pack_path, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          last_signal_kind = excluded.last_signal_kind,
          last_signal_signature = excluded.last_signal_signature,
          injected_at_turn = excluded.injected_at_turn,
          retry_count = excluded.retry_count,
          acknowledged = 0,
          total_signals_sent = excluded.total_signals_sent,
          consecutive_unacked = excluded.consecutive_unacked,
          recovery_pack_path = excluded.recovery_pack_path,
          updated_at = excluded.updated_at
      `)
      .run(
        cid,
        prev.lastAnchorVarTokens,
        kind || null,
        signature || null,
        Number(turnIndex) || 0,
        nextRetry,
        nextSent,
        prev.totalSignalsAcked,
        nextUnacked,
        nextPackPath,
        now
      );
    return this.getSignalState(cid);
  }

  recordSignalAck(conversationId, anchorVarTokens = 0) {
    this.open();
    const cid = conversationId || "default";
    const prev = this.getSignalState(cid);
    const now = new Date().toISOString();
    const shouldIncrementAck = !prev.acknowledged && prev.totalSignalsSent > prev.totalSignalsAcked;
    const nextAcked = shouldIncrementAck ? prev.totalSignalsAcked + 1 : prev.totalSignalsAcked;
    const safeAnchor = Math.max(0, Math.round(Number(anchorVarTokens) || 0));

    this.db
      .prepare(`
        INSERT INTO signal_state (
          conversation_id, last_anchor_var_tokens, last_signal_kind, last_signal_signature,
          injected_at_turn, retry_count, acknowledged, total_signals_sent, total_signals_acked,
          consecutive_unacked, recovery_pack_path, updated_at
        )
        VALUES (?, ?, NULL, NULL, 0, 0, 1, ?, ?, 0, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          last_anchor_var_tokens = excluded.last_anchor_var_tokens,
          retry_count = 0,
          acknowledged = 1,
          total_signals_acked = excluded.total_signals_acked,
          consecutive_unacked = 0,
          updated_at = excluded.updated_at
      `)
      .run(cid, safeAnchor, prev.totalSignalsSent, nextAcked, prev.recoveryPackPath, now);
    return this.getSignalState(cid);
  }

  updateRecoveryPack(conversationId, recoveryPackPath, { bumpUnacked = false } = {}) {
    this.open();
    const cid = conversationId || "default";
    const prev = this.getSignalState(cid);
    const now = new Date().toISOString();
    const nextUnacked = bumpUnacked ? prev.consecutiveUnacked + 1 : prev.consecutiveUnacked;
    this.db
      .prepare(`
        INSERT INTO signal_state (
          conversation_id, last_anchor_var_tokens, last_signal_kind, last_signal_signature,
          injected_at_turn, retry_count, acknowledged, total_signals_sent, total_signals_acked,
          consecutive_unacked, recovery_pack_path, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          consecutive_unacked = excluded.consecutive_unacked,
          recovery_pack_path = excluded.recovery_pack_path,
          updated_at = excluded.updated_at
      `)
      .run(
        cid,
        prev.lastAnchorVarTokens,
        prev.lastSignalKind,
        prev.lastSignalSignature,
        prev.injectedAtTurn,
        prev.retryCount,
        prev.acknowledged ? 1 : 0,
        prev.totalSignalsSent,
        prev.totalSignalsAcked,
        nextUnacked,
        recoveryPackPath || prev.recoveryPackPath,
        now
      );
    return this.getSignalState(cid);
  }

  resetSignalAnchor(conversationId, anchorVarTokens = 0) {
    this.open();
    const cid = conversationId || "default";
    const prev = this.getSignalState(cid);
    const now = new Date().toISOString();
    const safeAnchor = Math.max(0, Math.round(Number(anchorVarTokens) || 0));
    const shouldIncrementAck = !prev.acknowledged && prev.totalSignalsSent > prev.totalSignalsAcked;
    const nextAcked = shouldIncrementAck ? prev.totalSignalsAcked + 1 : prev.totalSignalsAcked;
    this.db
      .prepare(`
        INSERT INTO signal_state (
          conversation_id, last_anchor_var_tokens, last_signal_kind, last_signal_signature,
          injected_at_turn, retry_count, acknowledged, total_signals_sent, total_signals_acked,
          consecutive_unacked, recovery_pack_path, updated_at
        )
        VALUES (?, ?, NULL, NULL, 0, 0, 1, ?, ?, 0, NULL, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          last_anchor_var_tokens = excluded.last_anchor_var_tokens,
          last_signal_kind = NULL,
          last_signal_signature = NULL,
          injected_at_turn = 0,
          retry_count = 0,
          acknowledged = 1,
          total_signals_acked = excluded.total_signals_acked,
          consecutive_unacked = 0,
          recovery_pack_path = NULL,
          updated_at = excluded.updated_at
      `)
      .run(cid, safeAnchor, prev.totalSignalsSent, nextAcked, now);
    return this.getSignalState(cid);
  }

  upsertArchive({ conversationId, tag, scope = "milestone", summary, rawPointers = [] }) {
    this.open();
    const cid = conversationId || "default";
    const cleanTag = String(tag || "").trim();
    if (!cleanTag) {
      throw new Error("tag must be a non-empty string");
    }
    const cleanScope = String(scope || "milestone").trim() || "milestone";
    const cleanSummary = String(summary || "").trim();
    if (!cleanSummary) {
      throw new Error("summary must be a non-empty string");
    }
    const pointers = Array.isArray(rawPointers)
      ? rawPointers.map((p) => String(p).trim()).filter(Boolean)
      : [];
    const pointersJson = JSON.stringify(pointers);
    const pointersText = pointers.join(" ");
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(`
          INSERT INTO archives (conversation_id, tag, scope, summary, raw_pointers_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(conversation_id, tag) DO UPDATE SET
            scope = excluded.scope,
            summary = excluded.summary,
            raw_pointers_json = excluded.raw_pointers_json,
            created_at = excluded.created_at
        `)
        .run(cid, cleanTag, cleanScope, cleanSummary, pointersJson, now);

      const row = this.db
        .prepare("SELECT id FROM archives WHERE conversation_id = ? AND tag = ?")
        .get(cid, cleanTag);

      if (this.ftsEnabled) {
        this.db.prepare("DELETE FROM archives_fts WHERE archive_id = ?").run(row.id);
        this.db
          .prepare(
            "INSERT INTO archives_fts (archive_id, conversation_id, tag, scope, summary, raw_pointers) VALUES (?, ?, ?, ?, ?, ?)"
          )
          .run(row.id, cid, cleanTag, cleanScope, cleanSummary, pointersText);
      }

      this.db.exec("COMMIT;");
      return this._formatArchiveRow({
        id: row.id,
        conversation_id: cid,
        tag: cleanTag,
        scope: cleanScope,
        summary: cleanSummary,
        raw_pointers_json: pointersJson,
        created_at: now
      });
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
  }

  getArchiveByTag(tag, { conversationId, allSessions = false } = {}) {
    this.open();
    const cleanTag = String(tag || "").trim();
    if (!cleanTag) return [];

    if (allSessions || !conversationId) {
      return this.db
        .prepare("SELECT * FROM archives WHERE tag = ? ORDER BY id DESC")
        .all(cleanTag)
        .map((r) => this._formatArchiveRow(r));
    }

    return this.db
      .prepare("SELECT * FROM archives WHERE conversation_id = ? AND tag = ? ORDER BY id DESC")
      .all(conversationId, cleanTag)
      .map((r) => this._formatArchiveRow(r));
  }

  searchArchives(query, { conversationId, allSessions = false, limit = 5 } = {}) {
    this.open();
    const maxRows = Math.max(1, Math.min(25, Number(limit) || 5));
    const tokens = sanitizeFtsTokens(query);

    if (this.ftsEnabled && tokens.length > 0) {
      const matchExpr = tokens.join(" OR ");
      try {
        const sql =
          allSessions || !conversationId
            ? `
              SELECT a.*, bm25(archives_fts) AS rank
              FROM archives_fts f
              JOIN archives a ON a.id = f.archive_id
              WHERE archives_fts MATCH ?
              ORDER BY rank ASC, a.id DESC
              LIMIT ?
            `
            : `
              SELECT a.*, bm25(archives_fts) AS rank
              FROM archives_fts f
              JOIN archives a ON a.id = f.archive_id
              WHERE archives_fts MATCH ? AND a.conversation_id = ?
              ORDER BY rank ASC, a.id DESC
              LIMIT ?
            `;
        const rows =
          allSessions || !conversationId
            ? this.db.prepare(sql).all(matchExpr, maxRows)
            : this.db.prepare(sql).all(matchExpr, conversationId, maxRows);
        if (rows.length > 0) {
          return rows.map((r) => this._formatArchiveRow(r));
        }
      } catch {
        // Fall through to LIKE fallback
      }
    }

    const plainTokens = tokens
      .map((t) => t.replace(/^"+|"+$/g, "").trim())
      .filter(Boolean)
      .slice(0, 12);

    if (plainTokens.length > 0) {
      const scoreTerms = plainTokens.map(
        () => "(CASE WHEN (tag LIKE ? OR scope LIKE ? OR summary LIKE ? OR raw_pointers_json LIKE ?) THEN 1 ELSE 0 END)"
      );
      const whereTerms = plainTokens.map(
        () => "(tag LIKE ? OR scope LIKE ? OR summary LIKE ? OR raw_pointers_json LIKE ?)"
      );
      const likeParams = [];
      for (const tk of plainTokens) {
        const pat = `%${tk}%`;
        likeParams.push(pat, pat, pat, pat);
      }
      const whereParams = [...likeParams];
      const tokenSql =
        allSessions || !conversationId
          ? `
            SELECT *, (${scoreTerms.join(" + ")}) AS hit_score
            FROM archives
            WHERE (${whereTerms.join(" OR ")})
            ORDER BY hit_score DESC, id DESC
            LIMIT ?
          `
          : `
            SELECT *, (${scoreTerms.join(" + ")}) AS hit_score
            FROM archives
            WHERE conversation_id = ? AND (${whereTerms.join(" OR ")})
            ORDER BY hit_score DESC, id DESC
            LIMIT ?
          `;
      const tokenRows =
        allSessions || !conversationId
          ? this.db.prepare(tokenSql).all(...likeParams, ...whereParams, maxRows)
          : this.db.prepare(tokenSql).all(...likeParams, conversationId, ...whereParams, maxRows);
      if (tokenRows.length > 0) {
        return tokenRows.map((r) => this._formatArchiveRow(r));
      }
    }

    const q = `%${String(query || "").trim()}%`;
    const fallbackSql =
      allSessions || !conversationId
        ? `
          SELECT * FROM archives
          WHERE tag LIKE ? OR summary LIKE ? OR raw_pointers_json LIKE ?
          ORDER BY id DESC
          LIMIT ?
        `
        : `
          SELECT * FROM archives
          WHERE conversation_id = ? AND (tag LIKE ? OR summary LIKE ? OR raw_pointers_json LIKE ?)
          ORDER BY id DESC
          LIMIT ?
        `;
    const rows =
      allSessions || !conversationId
        ? this.db.prepare(fallbackSql).all(q, q, q, maxRows)
        : this.db.prepare(fallbackSql).all(conversationId, q, q, q, maxRows);
    return rows.map((r) => this._formatArchiveRow(r));
  }

  listArchives({ conversationId, allSessions = false, limit = 10 } = {}) {
    this.open();
    const maxRows = Math.max(1, Math.min(50, Number(limit) || 10));
    const rows =
      allSessions || !conversationId
        ? this.db.prepare("SELECT * FROM archives ORDER BY id DESC LIMIT ?").all(maxRows)
        : this.db
            .prepare("SELECT * FROM archives WHERE conversation_id = ? ORDER BY id DESC LIMIT ?")
            .all(conversationId, maxRows);
    return rows.map((r) => this._formatArchiveRow(r));
  }

  listArchivesAsc(conversationId, { limit = 50 } = {}) {
    this.open();
    if (!conversationId) return [];
    const maxRows = Math.max(1, Math.min(100, Number(limit) || 50));
    return this.db
      .prepare(
        `SELECT * FROM (
          SELECT * FROM archives WHERE conversation_id = ? ORDER BY id DESC LIMIT ?
        ) ORDER BY id ASC`
      )
      .all(conversationId, maxRows)
      .map((r) => this._formatArchiveRow(r));
  }

  saveCheckpoint({ conversationId, goal, payload, filePath = null, relayConversationId = null }) {
    this.open();
    const cid = conversationId || "default";
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(payload || {});
    const info = this.db
      .prepare(`
        INSERT INTO checkpoints (conversation_id, goal, payload_json, file_path, relay_conversation_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(cid, String(goal || ""), payloadJson, filePath, relayConversationId, now);

    const row = this.db
      .prepare("SELECT * FROM checkpoints WHERE id = ?")
      .get(info.lastInsertRowid);
    return this._formatCheckpointRow(row);
  }

  _isAuthoredCheckpoint(cp) {
    const inv = cp?.payload?.verified_invariants;
    return Array.isArray(inv) && inv.some((item) => typeof item === "string" && item.trim().length > 0);
  }

  getCheckpointById(id, { conversationId = null, allSessions = false } = {}) {
    this.open();
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return null;
    const row =
      allSessions || !conversationId
        ? this.db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(numId)
        : this.db
            .prepare("SELECT * FROM checkpoints WHERE id = ? AND conversation_id = ?")
            .get(numId, conversationId);
    return row ? this._formatCheckpointRow(row) : null;
  }

  getLatestCheckpoint(conversationId, { authoredOnly = false } = {}) {
    this.open();
    if (!authoredOnly) {
      const row = conversationId
        ? this.db
            .prepare("SELECT * FROM checkpoints WHERE conversation_id = ? ORDER BY id DESC LIMIT 1")
            .get(conversationId)
        : this.db.prepare("SELECT * FROM checkpoints ORDER BY id DESC LIMIT 1").get();
      return row ? this._formatCheckpointRow(row) : null;
    }
    const rows = conversationId
      ? this.db
          .prepare("SELECT * FROM checkpoints WHERE conversation_id = ? ORDER BY id DESC")
          .all(conversationId)
      : this.db.prepare("SELECT * FROM checkpoints ORDER BY id DESC").all();
    for (const row of rows) {
      const cp = this._formatCheckpointRow(row);
      if (this._isAuthoredCheckpoint(cp)) return cp;
    }
    return null;
  }

  getGlobalSummary({ archiveLimit = 50, checkpointLimit = 50, sinceIso = null } = {}) {
    this.open();
    const cutoff = typeof sinceIso === "string" && sinceIso.trim() ? sinceIso.trim() : null;
    const maxArch = Math.max(1, Math.min(100, Number(archiveLimit) || 50));
    const maxCp = Math.max(1, Math.min(100, Number(checkpointLimit) || 50));

    const watermarks = (
      cutoff
        ? this.db
            .prepare("SELECT conversation_id, last_tier, last_active_tokens, updated_at FROM watermarks WHERE updated_at >= ? ORDER BY updated_at DESC")
            .all(cutoff)
        : this.db
            .prepare("SELECT conversation_id, last_tier, last_active_tokens, updated_at FROM watermarks ORDER BY updated_at DESC")
            .all()
    ).map((r) => ({
      conversationId: r.conversation_id,
      lastTier: Number(r.last_tier) || 0,
      lastActiveTokens: Number(r.last_active_tokens) || 0,
      updatedAt: r.updated_at
    }));

    let tier1Sessions = 0;
    let tier2Sessions = 0;
    for (const w of watermarks) {
      if (w.lastTier >= 1) tier1Sessions += 1;
      if (w.lastTier >= 2) tier2Sessions += 1;
    }

    const totalArchives = Number(
      (cutoff
        ? this.db.prepare("SELECT COUNT(*) AS c FROM archives WHERE created_at >= ?").get(cutoff)
        : this.db.prepare("SELECT COUNT(*) AS c FROM archives").get())?.c || 0
    );
    const allArchivePointers = cutoff
      ? this.db.prepare("SELECT raw_pointers_json FROM archives WHERE created_at >= ?").all(cutoff)
      : this.db.prepare("SELECT raw_pointers_json FROM archives").all();
    let totalRawPointers = 0;
    for (const row of allArchivePointers) {
      try {
        const arr = JSON.parse(row.raw_pointers_json || "[]");
        if (Array.isArray(arr)) totalRawPointers += arr.length;
      } catch {}
    }

    const archives = (
      cutoff
        ? this.db.prepare("SELECT * FROM archives WHERE created_at >= ? ORDER BY id DESC LIMIT ?").all(cutoff, maxArch)
        : this.db.prepare("SELECT * FROM archives ORDER BY id DESC LIMIT ?").all(maxArch)
    ).map((r) => this._formatArchiveRow(r));

    const cpCounts = cutoff
      ? this.db
          .prepare(
            "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN relay_conversation_id IS NOT NULL AND relay_conversation_id != '' THEN 1 ELSE 0 END), 0) AS relays FROM checkpoints WHERE created_at >= ?"
          )
          .get(cutoff)
      : this.db
          .prepare(
            "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN relay_conversation_id IS NOT NULL AND relay_conversation_id != '' THEN 1 ELSE 0 END), 0) AS relays FROM checkpoints"
          )
          .get();
    const checkpoints = (
      cutoff
        ? this.db.prepare("SELECT * FROM checkpoints WHERE created_at >= ? ORDER BY id DESC LIMIT ?").all(cutoff, maxCp)
        : this.db.prepare("SELECT * FROM checkpoints ORDER BY id DESC LIMIT ?").all(maxCp)
    ).map((r) => this._formatCheckpointRow(r));

    const signalStates = (
      cutoff
        ? this.db.prepare("SELECT * FROM signal_state WHERE updated_at >= ? ORDER BY updated_at DESC").all(cutoff)
        : this.db.prepare("SELECT * FROM signal_state ORDER BY updated_at DESC").all()
    ).map((r) => this._formatSignalStateRow(r));

    let totalSignalsSent = 0;
    let totalSignalsAcked = 0;
    let unackedSessions = 0;
    for (const s of signalStates) {
      totalSignalsSent += s.totalSignalsSent;
      totalSignalsAcked += s.totalSignalsAcked;
      if (!s.acknowledged) unackedSessions += 1;
    }
    const complianceRatePct =
      totalSignalsSent > 0 ? Math.round((totalSignalsAcked / totalSignalsSent) * 1000) / 10 : null;

    return {
      watermarks,
      tier1Sessions,
      tier2Sessions,
      totalWatermarkSessions: watermarks.length,
      signalStates,
      totalSignalsSent,
      totalSignalsAcked,
      complianceRatePct,
      unackedSessions,
      archives,
      totalArchives,
      totalRawPointers,
      checkpoints,
      totalCheckpoints: Number(cpCounts?.c || 0),
      totalRelays: Number(cpCounts?.relays || 0)
    };
  }

  _formatSignalStateRow(row) {
    return {
      conversationId: row.conversation_id,
      lastAnchorVarTokens: Number(row.last_anchor_var_tokens) || 0,
      lastSignalKind: row.last_signal_kind || null,
      lastSignalSignature: row.last_signal_signature || null,
      injectedAtTurn: Number(row.injected_at_turn) || 0,
      retryCount: Number(row.retry_count) || 0,
      acknowledged: Boolean(row.acknowledged),
      totalSignalsSent: Number(row.total_signals_sent) || 0,
      totalSignalsAcked: Number(row.total_signals_acked) || 0,
      consecutiveUnacked: Number(row.consecutive_unacked) || 0,
      recoveryPackPath: row.recovery_pack_path || null,
      updatedAt: row.updated_at || null
    };
  }

  _formatArchiveRow(row) {
    let rawPointers = [];
    try {
      rawPointers = JSON.parse(row.raw_pointers_json || "[]");
    } catch {
      rawPointers = [];
    }
    return {
      id: Number(row.id),
      conversationId: row.conversation_id,
      tag: row.tag,
      scope: row.scope,
      summary: row.summary,
      rawPointers,
      createdAt: row.created_at
    };
  }

  _formatCheckpointRow(row) {
    let payload = {};
    try {
      payload = JSON.parse(row.payload_json || "{}");
    } catch {
      payload = {};
    }
    return {
      id: Number(row.id),
      conversationId: row.conversation_id,
      goal: row.goal,
      payload,
      filePath: row.file_path || null,
      relayConversationId: row.relay_conversation_id || null,
      createdAt: row.created_at
    };
  }
}
