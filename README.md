---
# Maintained by wbfy. Write these keys only from what the project's owners have stated, never inferred from the code:
# - purpose (text): whose situation the project exists to change, and how
# - goals (list): the conditions under which the purpose is realized, highest priority first
# - nonGoals (list): what is deliberately left out
# - milestones (list): the checkpoints on the way to the goals, each a capability to ship or a business result to reach that can be decided as reached or not, as a target without its current value, in the order to reach them; delete a milestone once it is reached
# Each list holds at most five items.
# This repository is public: write here only what may be public.
purpose: People and AI agents work on any WillBooster repository without learning it first, because every repository follows the same conventions, runs the same commands, and shares the same code.
goals:
  - An AI agent develops, verifies, and releases in any WillBooster repository without repository-specific guidance from a person.
  - Every repository stays on the organization's current conventions without anyone configuring it by hand.
  - The same command does the same job in every repository, whatever its framework or deploy target.
  - Code that two or more WillBooster projects need exists once.
nonGoals:
  - Supporting repositories outside the WillBooster organizations (WillBooster, WillBoosterLab, and reviewfixloop) beyond best effort.
  - Running on Windows.
---

# shared

[![Test](https://github.com/WillBooster/shared/actions/workflows/test.yml/badge.svg)](https://github.com/WillBooster/shared/actions/workflows/test.yml)
[![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release)
[![wbfy](https://img.shields.io/badge/wbfy-22.10.6-1e90ff.svg)](https://github.com/WillBooster/shared/tree/main/packages/wbfy)

:recycle: An npm package designed for reusing general code across multiple projects at WillBooster Inc.

## Documents

- [Rules that `wbfy` and `wb` expect of target repositories](docs/expected-repository-rules.md)
