# Parallel Worktrees

Agent Skills-compatible skill for isolating parallel coding tasks in Git worktrees and integrating only verified merge candidates. 범용 코딩 에이전트용 Git worktree 작업 격리 및 통합 스킬입니다.

## Install

```sh
npx skills add hanana-kick/parallel-worktrees
```

Project-scoped installation is the default. To install globally for a specific agent:

```sh
npx skills add hanana-kick/parallel-worktrees --skill parallel-worktrees -g -a codex -y
```

Use `-a claude-code`, `-a cursor`, or another supported agent as needed. To list the available skill without installing it:

```sh
npx skills add hanana-kick/parallel-worktrees --list
```

Update with `npx skills update parallel-worktrees` (use `-g` for global scope if supported by your CLI version), or repeat the install command with the original scope and agent selection.

## Requirements

The skill scripts require Git, Node.js 18+ and Bash on Linux, macOS or WSL. The `skills` installer has its own Node.js requirements; see [the CLI documentation](https://github.com/vercel-labs/skills). No Python or third-party runtime packages are required by the skill.

## Usage

Ask your coding agent to use `parallel-worktrees` for changes in a Git repository. Read [SKILL.md](skills/parallel-worktrees/SKILL.md) and the [operations reference](skills/parallel-worktrees/references/operations.md) for command syntax, validation and recovery.

The coordinator uses cooperative local repository locking. Separate clones or machines require an external integration coordinator. It does not automatically fetch, push, or deploy.

## Self-test

From a clone of this repository:

```sh
sh skills/parallel-worktrees/scripts/worktree.sh help
node skills/parallel-worktrees/scripts/selftest.mjs
```

The tests create and clean up temporary Git repositories.
