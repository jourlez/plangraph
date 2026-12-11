// plangraph record capacity PERSON --sprint N[-M] --cap POINTS [--note TEXT]: the supported way to say that a person has less (or no) capacity in some sprints,
// for time off, a part-time stretch or a hire that starts late. It writes one capacity row per sprint on the person node (creating the person when the plan has
// none of that name) and nothing else: the solver, `check`, `status --sprint N` and `try` read the rows (lib/capacity.ts: a row can only lower the cap of its
// person; a row above the configured cap changes nothing). Never touches the tracker. Run `plangraph maintain build` afterwards.
import { openStore } from '../../lib/planstore.ts';
import { capOf } from '../../lib/model.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { usage, needBrain } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const MAX_SPAN = 52, MAX_SPRINT = 1_000_000, MAX_CAP = 100_000;
const PERSON = /^[^\u0000-\u001f\u007f‪-‮⁦-⁩]{1,80}$/u;

/** `6` as [6, 6], `6-7` as [6, 7]; throws the usage text for anything else, a span over 52 sprints included. */
function parseSprintRange(s: string): [number, number] {
  const m = /^(\d{1,7})(?:-(\d{1,7}))?$/.exec(String(s).trim()), text = '--sprint takes a sprint number or a range such as 6 or 6-7 (at most 52 sprints)';
  if (!m) throw usage(text);
  const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
  if (a < 1 || a > MAX_SPRINT || b > MAX_SPRINT || b < a || b - a + 1 > MAX_SPAN) throw usage(text);
  return [a, b];
}

function capacity(ctx: Ctx, args: Args<{ sprint?: string; cap?: number; note?: string }>): number {
  needBrain(ctx);
  const person = args.positionals[0] as string, v = args.values;
  if (!PERSON.test(person) || person.trim() !== person) throw usage('record capacity needs the person as the first argument: 1 to 80 characters, no control characters');
  if (v.sprint === undefined) throw usage('record capacity needs --sprint N or --sprint N-M');
  if (v.cap === undefined) throw usage('record capacity needs --cap POINTS (0 or more)');
  if (!(v.cap >= 0) || v.cap > MAX_CAP) throw usage(`--cap is a number of points from 0 to ${MAX_CAP}`);
  const [from, to] = parseSprintRange(v.sprint), store = openStore(ctx);
  const known = store.readKind('person', { defaults: false }).some((p) => p.id === person);
  if (!known) store.addRows('person', [{ id: person, name: person }], { precheck: true });
  const note = v.note === undefined ? {} : { note: oneLine(v.note, 200) };
  store.addRows('capacity', Array.from({ length: to - from + 1 }, (_, i) => ({ person, sprint: from + i, sp: v.cap as number, ...note })), { precheck: true });
  const config = capOf(ctx.config(), person), above = v.cap > config;
  ctx.io.out(`capacity: ${oneLine(person, 80)} S${from}${to > from ? `-S${to}` : ''} cap ${v.cap}${known ? '' : ' (person added)'}; the configured cap is ${config}${above ? ' (a row above it changes nothing: rows only lower a cap)' : ''}`);
  ctx.io.out('run plangraph maintain build: the index and the solver input read the rows');
  ctx.io.data?.({ person, from, to, cap: v.cap, config, personAdded: !known }, { next: ['plangraph maintain build'] });
  return 0;
}

export const commands: CommandMap = {
  'record capacity': { run: capacity as never, positionals: [1, 1], writes: 'text', guard: 'strict', options: { sprint: { type: 'string' }, cap: { type: 'number' }, note: { type: 'string' } },
    summary: 'PERSON --sprint N[-M] --cap POINTS [--note TEXT]: time off or a partial sprint, one capacity row per sprint (a row only lowers the cap); adds the person when missing' },
};
