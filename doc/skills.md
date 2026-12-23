# AI agent skill

Rupress ships a standard [Agent Skill](https://agentskills.io) so coding agents can build
servers and apps with `@trixtylab/rupress`. The skill lives in the repository at
[`skills/rupress`](../skills/rupress/SKILL.md). It is distributed from the repository and is
not included in the npm package tarball.

It works with any agent that reads the Agent Skills layout: OpenCode, Claude Code, Codex,
Cursor and the rest of the agents supported by the [`skills`](https://github.com/vercel-labs/skills)
CLI.

## Installation

Install the skill directly from the repository:

```bash
npx skills add TrixtyLab/Rupress --skill rupress
```

Pass `-g` to `skills add` to install it globally instead of per project, or `--copy` to copy the
files instead of linking them.

## Layout

```text
skills/rupress/
└── SKILL.md                  # instructions, workflow, core model and guardrails
```

The skill does not duplicate the documentation: `SKILL.md` instructs the agent to locate and read
the full documentation that is installed inside the package.

## Package documentation

The npm package already ships the complete documentation in `doc/` (included in the published
tarball). `SKILL.md` tells the agent to locate the installed package and read that documentation
as the single source of truth before writing or changing code:

```bash
node -e "const p=require('node:path'); console.log(p.join(p.dirname(require.resolve('@trixtylab/rupress/package.json')), 'doc'))"
```

This resolves to `node_modules/@trixtylab/rupress/doc/` in a flat install (pnpm and monorepos
resolve to the real package directory). The skill includes a task-to-document table pointing to
`getting-started.md`, `api.md`, `validation.md`, `authentication.md`, `security.md`,
`frontend.md`, `cli.md`, `http-statuses.md`, `limitations.md`, `architecture.md` and
`development.md`. Once the dependency is installed, the agent can read them offline without
network access.

## Maintenance

When the public API or CLI changes:

1. Update the source documentation in `doc/`.
2. Update `skills/rupress/SKILL.md` if the workflow, core model, task-to-document table or
   guardrails changed.
3. Check that `pnpm dlx skills add ./ --list` discovers `rupress`.
