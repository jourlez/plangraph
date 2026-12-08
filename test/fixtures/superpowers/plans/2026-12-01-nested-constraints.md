# Gadget Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Sync gadgets to a mirror.

## Global Constraints

- Gadget ids are lowercase.
  - Ids never contain spaces.
  - Ids are at most 40 characters.
- Mirror writes are retried.
  and the retry is bounded.
  - At most 3 attempts.
  - Backoff doubles each time.

## Review Focus

  - Orphan indented bullet with no parent.
- Top-level review item.

  - Indented bullet after a blank line.

---

### Task 1: Mirror writer

**Files:**
- Create: `src/sync/mirror.mjs`
- Test: `test/sync/mirror.test.mjs`

- [ ] **Step 1: Write the failing test**
