# Sincronización de inventario Implementation Plan

**Goal:** Copiar las existencias del almacén principal al secundario.

**Spec:** docs/specs/sincronizacion-de-inventario.md

---

### Task GEN-1: Copia nocturna

**Spec coverage:** H1, CA1

**Files:**
- Create: `src/copia.ts`

- [ ] **Step 1: Escribir la copia**

### Task GEN-2: Bajas y conflictos

**Spec coverage:** H2, CA2–CA3

**Interfaces:**
- Consumes: Task GEN-1

- [ ] **Step 1: Propagar las bajas**

### Task GEN-3: Informe semanal

**Spec coverage:** CA9

- [ ] **Step 1: Escribir el informe**
