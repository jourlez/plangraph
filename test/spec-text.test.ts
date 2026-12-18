// Text helpers, phrase sets and lexicons of the spec reader. The lexicons are data: every claim about a modal word is a row of a table here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cap, cleanDoc, fold, norm, oneSpace, sha, slug, splitSentences, words } from '../lib/spec/text.ts';
import { PhraseSet, buildLexicon, guessLang, lexiconFor, shippedLangs, shippedLexicon } from '../lib/spec/lexicon.ts';

test('cleanDoc composes accents, unifies line ends and removes control and bidi characters', () => {
  assert.equal(cleanDoc('Debá'), 'Debá');
  assert.equal(cleanDoc('a\r\nb\rc\u0000d‮e​f g﻿h\u0085'), 'a\nb\ncdefgh');
  assert.equal(cleanDoc('tab\there'), 'tab\there');
});

test('fold, words, norm and slug', () => {
  assert.equal(fold('Deberá ÑANDÚ'), 'debera nandu');
  assert.deepEqual(words('El sistema, debe (2 veces)!'), ['el', 'sistema', 'debe', '2', 'veces']);
  assert.equal(norm('  • Registrar  los DATOS.'), 'registrar los datos');
  assert.equal(slug('MÓDULO Facturación / Cobros'), 'modulo-facturacion-cobros');
  assert.equal(slug('???'), 'x');
  assert.equal(slug('a'.repeat(60)).length, 40);
  assert.equal(slug(`${'a'.repeat(39)} b`), 'a'.repeat(39));
  assert.equal(sha('x', 8).length, 8);
  assert.equal(cap('abcdef', 4), 'abc…');
  assert.equal(cap('abc', 4), 'abc');
  assert.equal(oneSpace(' a \n b\t c '), 'a b c');
});

const split = (t: string, abbr: string[] = ['etc', 'p.ej', 'sr']): string[] => splitSentences(t, new Set(abbr)).map((s) => s.text);
test('splitSentences: stops, semicolons, abbreviations, numbers, closers, offsets', () => {
  assert.deepEqual(split('Uno. Dos? Tres! Cuatro; cinco'), ['Uno.', 'Dos?', 'Tres!', 'Cuatro;', 'cinco']);
  assert.deepEqual(split('Ver el punto 3.1 del anexo. Luego sigue.'), ['Ver el punto 3.1 del anexo.', 'Luego sigue.']);
  assert.deepEqual(split('Use etc. Then stop. El Sr. Pérez vino.'), ['Use etc. Then stop.', 'El Sr. Pérez vino.']);
  assert.deepEqual(split('A. B. Lopez dijo que no. Fin.'), ['A. B. Lopez dijo que no.', 'Fin.']);
  assert.deepEqual(split('3. Alcance del sistema. Texto.'), ['3. Alcance del sistema.', 'Texto.']);
  assert.deepEqual(split('Dijo "sí". Y se fue (rápido). 5 minutos'), ['Dijo "sí".', 'Y se fue (rápido).', '5 minutos']);
  assert.deepEqual(split('termina en minúscula. sigue minúscula. Mayúscula'), ['termina en minúscula. sigue minúscula.', 'Mayúscula']);
  assert.deepEqual(split('fin. '), ['fin.']);
  assert.deepEqual(split(''), []);
  assert.deepEqual(split('Versión 2. El sistema.'), ['Versión 2.', 'El sistema.']);
  const out = splitSentences('Uno.  Dos.', new Set());
  assert.deepEqual(out.map((s) => s.start), [0, 6]);
});
test('splitSentences: a language adds its own sentence openers through its lexicon', () => {
  assert.deepEqual(splitSentences('Hola. ¿Qué tal? ¡Bien!', new Set()).map((s) => s.text), ['Hola. ¿Qué tal?', '¡Bien!'], 'after a full stop, a sentence starts only at a capital, a digit or a mark the language declares');
  assert.deepEqual(splitSentences('Hola. ¿Qué tal? ¡Bien!', new Set(), '¿¡').map((s) => s.text), ['Hola.', '¿Qué tal?', '¡Bien!']);
  assert.equal(shippedLexicon('es')?.openers, '¿¡');
  assert.equal(shippedLexicon('en')?.openers, '');
  assert.equal(buildLexicon('zz', { sentence_openers: 5 }).openers, '');
});
test('splitSentences is linear on hostile text', () => {
  const t = `${'a.'.repeat(60000)} ${'. '.repeat(30000)}`;
  const t0 = Date.now();
  splitSentences(t, new Set());
  assert.ok(Date.now() - t0 < 2000);
});

test('PhraseSet: words in a row, gaps, anchors, longest match without overlap, junk entries', () => {
  const ps = new PhraseSet(['debe', 'se debe', 'debe de', 'al menos ... siguientes', '^ nota', 'no debe', '', 7, 'x'.repeat(300), '...', '^']);
  assert.equal(ps.size, 6);
  const ws = (s: string): string[] => words(s);
  assert.equal(ps.hits(ws('el sistema se debe cargar')), 1);
  assert.equal(ps.hits(ws('debe de cargar y debe guardar')), 2);
  assert.equal(ps.hits(ws('no debe fallar')), 1);
  assert.equal(ps.hits(ws('al menos las siguientes funciones')), 1);
  assert.equal(ps.hits(ws('al menos estas cosas')), 0);
  assert.equal(ps.hits(ws('nota: algo')), 1);
  assert.equal(ps.hits(ws('ver nota: algo')), 0);
  assert.equal(ps.hits(ws('debe y debe y debe'), true), 1);
  assert.equal(ps.has(ws('nada')), false);
  assert.equal(new PhraseSet([]).hits(ws('debe')), 0);
});

test('lexicons: shipped languages, config extras, bad names and bad data', () => {
  assert.deepEqual(shippedLangs(), ['en', 'es']);
  assert.equal(shippedLexicon('xx'), null);
  assert.equal(shippedLexicon('../etc/passwd'), null);
  assert.equal(shippedLexicon('EN'), null);
  const es = shippedLexicon('es');
  assert.ok(es?.usable && es.mandatory.size > 10);
  assert.equal(shippedLexicon('es'), es, 'cached');
  const lx = buildLexicon('zz', { mandatory: 'debe', stopwords: [1, 'La'], verbs: ['Hacer'] });
  assert.equal(lx.usable, false);
  assert.ok(lx.stop.has('la') && lx.verbs.has('hacer'));
  const fr = lexiconFor('fr', { fr: { mandatory: ['doit', 'devra'], optional: ['peut'] } });
  assert.ok(fr?.usable && fr.mandatory.has(words('il doit partir')));
  assert.equal(lexiconFor('fr'), null);
  const mixed = lexiconFor('es', { es: { optional: ['quizas'] } });
  assert.ok(mixed?.mandatory.size && mixed.optional.has(['quizas']) && !mixed.optional.has(['podra']), 'a list the config names replaces the shipped one, the others stay');
  assert.equal(lexiconFor('en', {}), shippedLexicon('en'));
  assert.ok(lexiconFor('en', { en: {} })?.usable);
  assert.equal(lexiconFor('xx1', { xx1: { mandatory: ['doit'] } })?.usable, true, 'a name that is no shipped language reads no file; the config entry alone is the lexicon');
});

test('guessLang votes by stop words', () => {
  const lex = shippedLangs().map((l) => shippedLexicon(l) as NonNullable<ReturnType<typeof shippedLexicon>>);
  assert.equal(guessLang('El sistema debe permitir que los usuarios se registren en la plataforma', lex), 'es');
  assert.equal(guessLang('The system shall allow the users to register in the platform', lex), 'en');
  assert.equal(guessLang('Compute route', lex), null);
  assert.equal(guessLang('xyz qrs', []), null);
  assert.equal(guessLang('the el the el the el', lex), null, 'a tie is no answer');
  assert.equal(guessLang('the the the', [buildLexicon('nn', {}), lex[0] as never]), 'en');
});

// ---- the lexicon data: one row per modal word, with the strength a reader must give it ----
type Row = [string, 'mandatory' | 'optional' | 'none' | 'prohibition'];
const TABLES: Record<string, Row[]> = {
  es: [
    ['El sistema debe permitir el registro', 'mandatory'], ['El sistema deberá permitir el registro', 'mandatory'], ['Los módulos deben integrarse', 'mandatory'], ['Los módulos deberán integrarse', 'mandatory'],
    ['El módulo debe de generar reportes', 'mandatory'], ['Se debe conservar el historial', 'mandatory'], ['Se requiere que el sistema avise', 'mandatory'], ['Es requerimiento contar con una bitácora', 'mandatory'],
    ['Que permita registrar pagos', 'mandatory'], ['El sistema tendrá que validar el acceso', 'mandatory'], ['El sistema no debe permitir dos sesiones', 'prohibition'], ['El usuario no podrá modificar el folio', 'prohibition'],
    ['El despachador podrá reasignar la ruta', 'optional'], ['Sería deseable contar con una API', 'optional'], ['Opcionalmente se enviará un correo', 'optional'], ['El sistema debería avisar', 'optional'],
    ['La flota tiene muchas unidades', 'none'], ['Hoy el control se lleva en hojas de cálculo', 'none'],
  ],
  en: [
    ['The system shall record positions', 'mandatory'], ['The system MUST reject old reports', 'mandatory'], ['Users are required to sign in', 'mandatory'], ['The platform must not store card numbers', 'prohibition'],
    ['The system shall not delete audit data', 'prohibition'], ['The system should display the last position', 'optional'], ['The system MAY provide an export', 'optional'], ['Reports are recommended weekly', 'optional'],
    ['This document lists what the platform has to do', 'none'], ['The fleet has many vehicles', 'none'],
  ],
};
for (const [lang, rows] of Object.entries(TABLES)) {
  test(`lexicon ${lang}: modal words`, () => {
    const lx = shippedLexicon(lang) as NonNullable<ReturnType<typeof shippedLexicon>>;
    for (const [text, want] of rows) {
      const ws = words(text), got = lx.prohibition.has(ws) ? 'prohibition' : lx.mandatory.has(ws) ? 'mandatory' : lx.optional.has(ws) ? 'optional' : 'none';
      assert.equal(got, want, text);
    }
  });
}
