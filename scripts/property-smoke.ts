// SPDX-License-Identifier: Apache-2.0
/**
 * Property-based tests for the code that reads input it did not write.
 *
 * The other suites assert examples: this response parses to that record. An example proves
 * the case its author thought of. The defect fixed in the XML reader in November -- a comment
 * that reassembled itself once another was removed -- was not a case anyone had thought of,
 * and it sat behind a suite of passing examples.
 *
 * Here the inputs are generated. Each property states something that must hold for EVERY
 * input of a kind, and fast-check searches for one that breaks it, then shrinks what it
 * finds to the smallest input that still does. Four surfaces are covered, chosen because
 * each parses or produces a string that crosses a trust boundary:
 *
 *   - the XML reader, fed by a national identity gateway;
 *   - the CSV reader, fed by a register extract somebody exported by hand;
 *   - resident IDs, in every format a jurisdiction can configure;
 *   - the QR payload, scanned from paper by a verifier that may be offline.
 *
 * A failure prints the seed and the shrunk counterexample. Re-run with that seed to
 * reproduce it:  PROPERTY_SEED=<seed> npm run smoke:properties
 */
import fc from 'fast-check';
import { parseCsv, parseXml } from '../src/core/foundational/util';
import {
  DEFAULT_ID_FORMAT,
  IdFormat,
  generateResidentId,
  isValidResidentId,
  residentIdPattern,
} from '../src/core/residency/resident-id';
import { parseQrPayload } from '../src/core/offline/qr';

let pass = 0;
let fail = 0;

const seed = process.env.PROPERTY_SEED ? Number(process.env.PROPERTY_SEED) : undefined;
const RUNS = Number(process.env.PROPERTY_RUNS ?? 500);

/** Run one property. A counterexample is a failed check, reported with how to replay it. */
function property<T>(name: string, arb: fc.Arbitrary<T>, predicate: (value: T) => boolean | void): void {
  try {
    fc.assert(fc.property(arb, predicate), { numRuns: RUNS, seed });
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}`);
    console.log(
      String((e as Error).message)
        .split('\n')
        .slice(0, 12)
        .map((l) => `      ${l}`)
        .join('\n'),
    );
  }
}

// ---- Generators ----------------------------------------------------------------------

/** An XML element name: a letter, then letters and digits. */
const tagName = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);

/** Text as a source would send it: the five predefined entities, escaped. */
function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Leaf text the reader should hand back unchanged: printable, and not blank at either end,
 * because surrounding whitespace in an element is formatting, not content.
 */
const leafText = fc
  .string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 40 })
  .filter((s) => s.trim() === s && s.length > 0);

/** A CSV field, quoted the way RFC 4180 says to: always, with quotes doubled. */
function csvField(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/** Every resident ID format a config can express with the built-in alphabets. */
const idFormat: fc.Arbitrary<IdFormat> = fc.record({
  alphabet: fc.constantFrom('crockford32', 'numeric', 'alphanumeric', 'hex') as fc.Arbitrary<IdFormat['alphabet']>,
  groups: fc.array(fc.integer({ min: 1, max: 8 }), { minLength: 1, maxLength: 4 }),
  separator: fc.constantFrom('-', '.', '/', ''),
  case: fc.constantFrom('upper', 'lower') as fc.Arbitrary<IdFormat['case']>,
  prefix: fc.oneof(
    fc.constant({ mode: 'unit' as const }),
    fc.constant({ mode: 'country' as const }),
    fc.constant({ mode: 'none' as const }),
    fc.record({ mode: fc.constant('static' as const), value: fc.constantFrom('RES', 'KD', 'X1') }),
  ),
  checkDigit: fc.record({
    enabled: fc.boolean(),
    algorithm: fc.constantFrom('crockford-sha256', 'luhn', 'mod97-10', 'none') as fc.Arbitrary<
      IdFormat['checkDigit']['algorithm']
    >,
  }),
});

const unitCode = fc.constantFrom('KT', 'KD', 'LA', 'NG-KD', '047');

// ---- Properties ----------------------------------------------------------------------

function main(): void {
  console.log(`\n== Property-based tests (${RUNS} generated cases each${seed === undefined ? '' : `, seed ${seed}`}) ==\n`);

  console.log('XML reader:');
  property('never throws, whatever it is given', fc.string({ maxLength: 400 }), (s) => {
    parseXml(s);
  });
  property(
    'never throws on input built from markup fragments',
    fc
      .array(fc.constantFrom('<', '>', '</', '/>', '<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '&', ';', 'a', ' ', '"', '='), {
        maxLength: 60,
      })
      .map((parts) => parts.join('')),
    (s) => {
      parseXml(s);
    },
  );
  property(
    'a leaf element comes back as the text that was sent',
    fc.tuple(tagName, tagName, leafText),
    ([root, leaf, text]) => {
      const parsed = parseXml(`<${root}><${leaf}>${escapeXml(text)}</${leaf}></${root}>`) as Record<
        string,
        Record<string, unknown>
      >;
      return parsed[root][leaf] === text;
    },
  );
  property(
    'a comment never contributes an element, whatever it contains',
    fc.tuple(
      fc
        .array(fc.constantFrom('<', '>', '!', '-', '<!', '<x>', '</x>', '<smuggled>1</smuggled>', 'a', ' '), {
          maxLength: 30,
        })
        .map((p) => p.join(''))
        // XML ends a comment at the first `--`, so a body containing one is two things, not
        // a comment. Everything else is fair: markup, openers, a lone hyphen.
        .filter((body) => !body.includes('--') && !body.endsWith('-')),
      leafText,
    ),
    ([commentBody, text]) => {
      // Whatever the comment holds, markup included, the document around it has one
      // element, and the reader must report exactly that one.
      const parsed = parseXml(`<r><!--${commentBody}--><v>${escapeXml(text)}</v></r>`) as Record<
        string,
        Record<string, unknown>
      >;
      const keys = Object.keys(parsed.r ?? {});
      return keys.length === 1 && keys[0] === 'v' && parsed.r.v === text;
    },
  );

  console.log('\nCSV reader:');
  property('never throws, whatever it is given', fc.string({ maxLength: 400 }), (s) => {
    parseCsv(s);
  });
  property(
    'quoted fields survive commas, quotes and line breaks',
    fc
      .uniqueArray(tagName, { minLength: 1, maxLength: 5 })
      .chain((header) =>
        fc.tuple(
          fc.constant(header),
          fc.array(
            fc.array(
              fc.string({ unit: 'grapheme-ascii', maxLength: 20 }).filter((s) => s.trim() === s && !s.includes('\r')),
              { minLength: header.length, maxLength: header.length },
            ),
            { maxLength: 6 },
          ),
        ),
      ),
    ([header, rows]) => {
      // A row that is blank in every column is skipped by design, so it is not sent.
      const sent = rows.filter((r) => r.some((v) => v !== ''));
      const text = [header.join(','), ...sent.map((r) => r.map(csvField).join(','))].join('\n') + '\n';
      const parsed = parseCsv(text);
      return (
        parsed.length === sent.length &&
        parsed.every((rec, i) => header.every((h, j) => rec[h] === sent[i][j]))
      );
    },
  );

  console.log('\nResident IDs:');
  property(
    'an ID generated under any format validates under that format',
    fc.tuple(idFormat, unitCode),
    ([format, unit]) => isValidResidentId(generateResidentId(unit, format, 'NG'), format),
  );
  property(
    'an ID in the default format matches the pattern published for integrators',
    unitCode,
    (unit) => new RegExp(`^${residentIdPattern(DEFAULT_ID_FORMAT)}$`).test(generateResidentId(unit)),
  );
  property(
    'validation answers true or false for any string, and never throws',
    fc.tuple(fc.string({ maxLength: 60 }), idFormat),
    ([s, format]) => typeof isValidResidentId(s, format) === 'boolean',
  );
  property('the body of a generated ID uses only its alphabet', fc.integer({ min: 1, max: 12 }), (n) => {
    const id = generateResidentId('KT', {
      ...DEFAULT_ID_FORMAT,
      alphabet: 'numeric',
      groups: [n],
      prefix: { mode: 'none' },
      checkDigit: { enabled: false, algorithm: 'none' },
    });
    return /^[0-9]+$/.test(id) && id.length === n;
  });

  console.log('\nQR payload:');
  property('never throws, whatever was scanned', fc.string({ maxLength: 300 }), (s) => {
    parseQrPayload(s);
  });
  property('a full-credential payload returns the credential it carried', fc.string({ maxLength: 300 }), (jwt) => {
    const parsed = parseQrPayload(`openres:vc:${jwt}`);
    return parsed !== null && parsed.kind === 'vc' && parsed.jwt === jwt;
  });
  property(
    'a pointer payload returns the ID and integrity value it carried',
    fc.tuple(fc.stringMatching(/^[A-Z0-9-]{1,24}$/), fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/)),
    ([residentId, integrity]) => {
      const parsed = parseQrPayload(`openres:ref:${residentId}:${integrity}`);
      return (
        parsed !== null && parsed.kind === 'ref' && parsed.residentId === residentId && parsed.integrity === integrity
      );
    },
  );
  property(
    'anything without the prefix is refused, not guessed at',
    fc.string({ maxLength: 120 }).filter((s) => !s.startsWith('openres:')),
    (s) => parseQrPayload(s) === null,
  );

  console.log(`\n== ${pass} passed, ${fail} failed ==`);
  if (fail > 0) process.exit(1);
}

main();
