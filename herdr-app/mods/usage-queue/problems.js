// What goes wrong with a job, kept where you can find it. No Herdr imports, so tests run it as is.
//
// Three places hold it:
//   state.json  jobs.<id>.problems  the unresolved ones, one per code: { code, message, where, since, lastAt, count }
//   history     warning / error / stopped / recovered events, written when a problem starts or ends
//   logs/<id>.log                   the detail: full stderr, argv and git state, redacted
//
// A problem that keeps happening (a poll that fails every 30 s) is logged once: later occurrences
// only bump `count` and `lastAt` in state.json. `recovered` is written when it clears.

export const LOG_KEEP_MS = 7 * 24 * 3_600_000;

const REDACTED = "[redacted]";
const SECRET_NAME = /token|secret|passw(or)?d|api[_-]?key|credential|authorization|private[_-]?key|cookie|session/i;

/** Values of the environment variables whose names look like secrets, to blank wherever they appear. */
export function envSecrets(env = {}) {
  return Object.entries(env).filter(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 6).map(([, v]) => v);
}

/** Text with tokens, keys, credentials in URLs, `name=value` secrets and `secrets` (exact values) blanked. */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join(REDACTED);
  return out
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, REDACTED)
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    .replace(/(\w+:\/\/)[^\s/:@]+:[^\s/@]+@/g, `$1${REDACTED}@`)
    .replace(/(["']?[\w.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|credential|authorization|private[_-]?key)[\w.-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, `$1${REDACTED}`);
}

/** The last `n` non-empty lines of `text`, each cut to 300 characters. */
export function tailLines(text, n = 5) {
  return String(text ?? "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim())
    .slice(-n).map((l) => (l.length > 300 ? l.slice(0, 299) + "…" : l));
}

// --- Unresolved problems: a map by code ---

/** Notes an occurrence. Resolves { first, changed, entry }: first when it wasn't there, changed when its message differs now. */
export function raise(map, { code, message, where = null }, now) {
  const cur = map[code];
  if (!cur) {
    const entry = { code, message, where, since: now, lastAt: now, count: 1 };
    map[code] = entry;
    return { first: true, changed: false, entry };
  }
  const changed = cur.message !== message;
  cur.count = (cur.count ?? 1) + 1;
  cur.lastAt = now;
  if (changed) cur.message = message;
  return { first: false, changed, entry: cur };
}

/** Clears a problem. Resolves what it was, with `after` (how long it lasted), or null if it wasn't there. */
export function clear(map, code, now) {
  const cur = map?.[code];
  if (!cur) return null;
  delete map[code];
  return { ...cur, after: Math.max(0, now - cur.since) };
}

/** A job's unresolved problems, oldest first: [{ code, message, since, count }]. A finished job has none that matter. */
export function problemsOf(entry, finished = false) {
  if (finished) return [];
  return Object.values(entry?.problems ?? {}).sort((a, b) => a.since - b.since)
    .map((p) => ({ code: p.code, message: p.message, since: p.since, count: p.count ?? 1 }));
}

// --- History events ---

/** The history event for a problem: `warning`, or `error` (fatal) with `fatal: true`. */
export function problemEvent(level, job, p, count = 1, secrets = []) {
  const e = {
    type: level, job, code: p.code, message: redact(p.message, secrets), where: p.where ?? null, cwd: p.cwd ?? null,
    cwdExists: p.cwdExists ?? null, stderr: tailLines(redact(p.stderr, secrets), 5), count,
  };
  if (level === "error") e.fatal = true;
  return e;
}

// --- The detail log ---

/** One timestamped block for logs/<id>.log. `p` may carry argv, exitCode, signal, stderr and git. */
export function logEntry(kind, at, p, secrets = []) {
  const lines = [`[${new Date(at).toISOString()}] ${kind.toUpperCase()}${p.code ? ` ${p.code}` : ""}`];
  const field = (k, v) => { if (v !== undefined && v !== null && v !== "") lines.push(`  ${k}: ${v}`); };
  field("message", p.message ?? p.reason);
  field("where", p.where);
  field("cwd", p.cwd ? `${p.cwd}${p.cwdExists === false ? " (missing)" : ""}` : null);
  field("argv", Array.isArray(p.argv) ? p.argv.join(" ") : p.argv);
  field("exit", p.exitCode !== undefined && p.exitCode !== null ? `code ${p.exitCode}` : p.signal ? `signal ${p.signal}` : null);
  field("after", p.after !== undefined ? `${Math.round(p.after / 1000)}s` : null);
  field("last seen", p.lastSeen ? new Date(p.lastSeen).toISOString() : null);
  if (p.git) lines.push("  git:", ...String(p.git).split("\n").map((l) => `    ${l}`));
  if (p.stderr && String(p.stderr).trim()) lines.push("  stderr:", ...String(p.stderr).trimEnd().split("\n").map((l) => `    ${l}`));
  return redact(lines.join("\n"), secrets) + "\n";
}

// --- Is a launched job still alive? ---

/**
 * Why a job that should be working has stopped, or null. `folderExists`: its worktree is there.
 * `agentStatus`: jobAgent's (null: no agent and none starting). An agent that's gone after
 * working is a finished job (trackFinish) or one with a PR to review, not a stopped one: only
 * an agent that never did anything is.
 */
export function stoppedReason({ launched, folderExists, agentStatus, now, startMs }) {
  if (!folderExists) {
    return { code: "worktree-missing", reason: "worktree missing", message: `The worktree ${launched.folder} no longer exists.` };
  }
  const quiet = launched.braked || launched.takenOver || launched.worked || launched.pr?.worked || launched.finishedAt || launched.pr?.number;
  if (agentStatus === null && !quiet && now - Math.max(launched.at ?? 0, launched.resumedAt ?? 0) > startMs) {
    return { code: "agent-exited", reason: "agent exited before doing any work", message: "The agent isn't running and never started work." };
  }
  return null;
}
