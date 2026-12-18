// Every command of the plangraph CLI. src/registry.ts registers these into the default registry (Map, frozen specs).
import { commands as surface } from './surface.ts';
import { commands as spec } from './spec.ts';

export const GROUPS = Object.freeze({ surface, spec });
