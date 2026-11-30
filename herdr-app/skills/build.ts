// Builds the usage-queue skill for each coding agent from skills/usage-queue/SKILL.md: the full
// skill (/usage-queue) and a short alias (/uq) that only runs when typed, never on its own.
// Pure: the template and the command in, files out. install.ts writes them.
//
//   Claude Code   <CLAUDE_CONFIG_DIR or ~/.claude>/skills/<name>/SKILL.md      /usage-queue, /uq
//   Codex         <CODEX_HOME or ~/.codex>/skills/<name>/SKILL.md              $usage-queue, $uq
//   Antigravity   ~/.gemini/config/skills/<name>/SKILL.md                      /usage-queue, /uq

export type Agent = "claude" | "codex" | "antigravity";
export const AGENTS: Agent[] = ["claude", "codex", "antigravity"];
export const NAMES = ["usage-queue", "uq"] as const;

const ARGUMENT_HINT = "[what to queue | status | list | status <id>]";
const ALIAS_DESCRIPTION = "Short for usage-queue: queue a job in Herdr's Usage Queue, or list or check queued jobs. Only when the user types /uq or $uq.";

/** The template's frontmatter fields and its body. */
export function parseTemplate(text: string): { fields: Record<string, string>; body: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) throw new Error("The skill template has no frontmatter.");
  const fields: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { fields, body: m[2].replace(/^\n+/, "") };
}

/** YAML for one value: plain when safe, else double-quoted. */
const yaml = (v: string | boolean) => typeof v === "boolean" || /^[\w ./,()'-]+$/.test(v) && !/: /.test(v) ? String(v) : JSON.stringify(v);

function frontmatter(fields: Record<string, string | boolean>): string {
  return `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${yaml(v)}`).join("\n")}\n---\n\n`;
}

/** Each file to write for one agent, by path relative to its skills folder. */
export function skillFiles(template: string, cli: string, agent: Agent): Record<string, string> {
  const { fields, body } = parseTemplate(template);
  const text = body.replaceAll("{{cli}}", cli);
  const files: Record<string, string> = {};
  for (const name of NAMES) {
    const alias = name !== "usage-queue";
    const head: Record<string, string | boolean> = { name, description: alias ? ALIAS_DESCRIPTION : fields.description };
    // Claude Code: show the arguments in the / menu; keep the alias out of the model's own choices.
    if (agent === "claude") {
      head["argument-hint"] = ARGUMENT_HINT;
      if (alias) head["disable-model-invocation"] = true;
    }
    files[`${name}/SKILL.md`] = frontmatter(head) + text;
    // Codex keeps invocation policy beside the skill, not in its frontmatter.
    if (agent === "codex" && alias) files[`${name}/agents/openai.yaml`] = "policy:\n  allow_implicit_invocation: false\n";
  }
  return files;
}
