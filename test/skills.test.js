import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, parseTemplate, skillFiles } from "../herdr-app/skills/build.ts";

const template = readFileSync(join(import.meta.dir, "..", "herdr-app", "skills", "usage-queue", "SKILL.md"), "utf8");
const CLI = "/bin/bun /home/me/cli.js";

/** A generated SKILL.md's frontmatter as an object (plain or double-quoted values). */
function head(text) {
  const { fields } = parseTemplate(text);
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.startsWith('"') ? JSON.parse(v) : v]));
}

describe("skillFiles", () => {
  test("every agent gets /usage-queue and the /uq alias, with the command filled in", () => {
    for (const agent of AGENTS) {
      const files = skillFiles(template, CLI, agent);
      for (const name of ["usage-queue", "uq"]) {
        const text = files[`${name}/SKILL.md`];
        expect(head(text).name).toBe(name);
        expect(text).toContain(`${CLI} <command> [options]`);
        expect(text).not.toContain("{{cli}}");
      }
    }
  });

  test("the full skill keeps the template's description, which names both commands and the phrase", () => {
    const { description } = head(skillFiles(template, CLI, "antigravity")["usage-queue/SKILL.md"]);
    expect(description).toBe(parseTemplate(template).fields.description);
    expect(description).toContain("/uq");
    expect(description).toContain("usage queue");
  });

  test("the alias only runs when typed: Claude's frontmatter flag, Codex's openai.yaml", () => {
    const claude = skillFiles(template, CLI, "claude");
    expect(head(claude["uq/SKILL.md"])["disable-model-invocation"]).toBe("true");
    expect(head(claude["usage-queue/SKILL.md"])["disable-model-invocation"]).toBeUndefined();
    expect(head(claude["uq/SKILL.md"])["argument-hint"]).toBe("[what to queue | status | list | status <id>]");

    const codex = skillFiles(template, CLI, "codex");
    expect(codex["uq/agents/openai.yaml"]).toContain("allow_implicit_invocation: false");
    expect(codex["usage-queue/agents/openai.yaml"]).toBeUndefined();
    // Codex and Antigravity get only name and description in the frontmatter.
    expect(Object.keys(head(codex["uq/SKILL.md"]))).toEqual(["name", "description"]);
    expect(Object.keys(head(skillFiles(template, CLI, "antigravity")["uq/SKILL.md"]))).toEqual(["name", "description"]);
  });

  test("list instructions tell agents to include model and effort (thinking level)", () => {
    for (const agent of AGENTS) {
      const files = skillFiles(template, CLI, agent);
      for (const name of ["usage-queue", "uq"]) {
        expect(files[`${name}/SKILL.md`]).toContain("model and effort (thinking");
      }
    }
  });
});
