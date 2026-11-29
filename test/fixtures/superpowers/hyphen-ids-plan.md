# Gadget Sync Implementation Plan

**Goal:** Sync gadgets between two stores.

## Review Focus

- A gadget renamed on one side must not be duplicated on the other.

---

### Task GEN-1: Gadget model

**Files:**
- Create: `src/gadget.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `Gadget` type.

- [ ] **Step 1: Write the model**

### Task GEN-2: Sync loop

**Files:**
- Create: `src/sync.ts`

**Interfaces:**
- Consumes: `Gadget` from Task GEN-1.
- Produces: `syncAll()`.

- [ ] **Step 1: Write the loop**
