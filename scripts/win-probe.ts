// TEMPORARY (Windows debugging): which step of the shared CLI fixture does not finish. Removed once the output is read.
import { copy, fixture, run, state } from '../test/helpers/cli-fixture.ts';
const say = (m: string) => console.log(`WPROBE ${new Date().toISOString().slice(11, 23)} ${m}`);
say('start');
state.FIX = await fixture(); say('fixture done');
const d = copy(); say('copy done');
for (const a of [['ticket', 'T-5'], ['status'], ['check'], ['forecast'], ['setup', 'doctor']]) { const r = await run(d, a); say(`${a.join(' ')} -> ${r.code}`); }
