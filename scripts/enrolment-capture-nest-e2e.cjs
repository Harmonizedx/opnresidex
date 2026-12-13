// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Enrolment capture over HTTP, against the real NestJS application on a real PostgreSQL
 * (ADR-0005).
 *
 * The smoke suite proves the rules. This proves what only exists at this layer: that the
 * routes need a registrar, that the validation pipe and the engine between them refuse what
 * a jurisdiction did not declare, that a photograph larger than the general body limit gets
 * through on the two routes that carry one and nowhere else, that the stored row survives the
 * database, that the printed document is drawn only for a credential that is valid and is
 * this resident's, that erasure empties the capture, and that the audit trail names fields
 * and never values. Run by scripts/run-sso-nest-e2e.sh on the same ephemeral database as the
 * other suites.
 */
require('reflect-metadata');
const http = require('node:http');
const { writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

let pass = 0;
let fail = 0;
const check = (name, cond, detail) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
};

function req(method, url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = { ...opts.headers };
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    if (body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(body));
      headers['content-type'] = 'application/json';
    }
    const r = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: json, text });
        });
      },
    );
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

// The mock source holds an identifier whose last digit is even. One deployment holds one
// record per person, so each enrolment below is a different person.
const HELD = '77700011102';
const HELD_2 = '77700011104';
const HELD_3 = '77700011106';
const HELD_4 = '77700011108';
const HELD_5 = '77700011110';
const HELD_6 = '77700011112';

// A JPEG by its first bytes, 150 kB: over the general 100 kB body limit, under maxBytes.
const PORTRAIT = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(150_000, 7)]).toString('base64');
const SMALL_PORTRAIT = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]).toString('base64');

const country = (code, name, capture, pdf = false) => `countryCode: ${code}
countryName: ${name}
defaultSubnationalUnit: DX
foundational:
  provider: MOCK
  identifierType: NIN
  inputs:
    - { key: nationalId, label: National ID }
  assuranceOnSuccess: verified
residency:
  minAssurance: verified
  humanReview:
    path: '${name} Residency Authority, Review Desk'
credential:
  issuerDid: did:web:id.${name.toLowerCase()}.example
  issuerName: ${name} Residency Authority
  type: StateResidencyCredential
  validityDays: 365
  context: [https://www.w3.org/ns/credentials/v2]
  appealPath: '${name} Residency Authority, Appeals Desk'
${
  capture
    ? `dataProtection:
  legalBases:
    - { id: DEMO-DPA-1, name: Identity photograph, kind: legal_obligation, instrument: 'Registration Law s.9', jurisdiction: ${code}, effectiveFrom: '2026-01-01' }
enrolment:
  attributes:
    - { key: ward, label: Ward, source: unit-list, level: ward, required: true }
    - { key: occupation, label: Occupation, source: free-text, maxLength: 32 }
    - { key: pollingUnit, label: Polling Unit, source: 'dataset:polling_units' }
  datasets:
    polling_units: [PU-001, PU-002]
  portrait:
    mode: stored
    maxBytes: 200000
    legalBasisRef: DEMO-DPA-1
idDocument:
  enabled: true
  fields: [residentId, fullName, subnationalUnit, ward, occupation]
  footer: ['Property of ${name}']
  showPortrait: true
`
    : ''
}${pdf ? 'idDocument:\n  enabled: true\n  format: pdf\n  fields: [residentId, fullName, subnationalUnit]\n' : ''}subnationalUnits:
  - { code: DX, name: Demo District, parent: ${code}, level: state }
  - { code: W1, name: First Ward, parent: DX, level: ward }
`;

async function main() {
  const cfgDir = mkdtempSync(join(tmpdir(), 'ors-capture-e2e-cfg-'));
  // ZZ declares a capture. YY is the same jurisdiction with none.
  writeFileSync(join(cfgDir, 'yy.yaml'), country('YY', 'Otherland', false));
  writeFileSync(join(cfgDir, 'zz.yaml'), country('ZZ', 'Demoland', true));
  // XX prints its document as PDF, in the font shipped with the software.
  writeFileSync(join(cfgDir, 'xx.yaml'), country('XX', 'Pdfland', false, true));
  process.env.NODE_ENV = 'test';
  process.env.COUNTRY_CONFIG_DIR = cfgDir;
  process.env.SUBJECT_PEPPER = 'capture-e2e-subject-pepper';
  process.env.ISSUER_KEY_BACKEND = 'dev';
  process.env.OIDC_COOKIE_SECRET = 'capture-e2e-cookie-secret-012345';
  process.env.ADMIN_API_KEY = 'capture-e2e-admin-key';
  process.env.PUBLIC_BASE_URL = 'http://localhost:8080';
  const officer = { 'x-admin-key': process.env.ADMIN_API_KEY };

  const { NestFactory } = require('@nestjs/core');
  const { json, urlencoded } = require('express');
  const { AppModule } = require('../dist/app.module');
  const { PlatformService } = require('../dist/platform/platform.service');
  const { portraitBodyParser } = require('../dist/platform/portrait-body');
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false });
  // The same two parsers, in the same order, as src/main.ts.
  const platform = app.get(PlatformService);
  app.use(portraitBodyParser(() => platform.listConfigs()));
  app.use(json());
  app.use(urlencoded({ extended: false }));
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');

  const issue = (countryCode, nationalId, over = {}, headers = officer) =>
    req('POST', `${base}/residency/issue`, {
      headers,
      body: { countryCode, subnationalUnit: 'DX', identifiers: { nationalId }, ...over },
    });

  console.log('\n== Enrolment capture over HTTP (real NestJS app + Postgres) ==\n');
  try {
    // --- A jurisdiction that declares nothing ---------------------------------------------
    const plainAttrs = await issue('YY', HELD, { attributes: { ward: 'W1' } });
    check('attributes sent to a jurisdiction that declares none are a 400', plainAttrs.status === 400 && plainAttrs.body.error === 'ENROLMENT_ATTRIBUTES_NOT_DECLARED', plainAttrs.text.slice(0, 160));
    const plainPortrait = await issue('YY', HELD, { portrait: { mime: 'image/jpeg', data: SMALL_PORTRAIT } });
    check('  so is a photograph', plainPortrait.status === 400 && plainPortrait.body.error === 'PORTRAIT_NOT_ACCEPTED', plainPortrait.text.slice(0, 160));
    const plain = await issue('YY', HELD);
    check('  and enrolment without either is unchanged', plain.status === 201 && plain.body.status === 'issued', plain.text.slice(0, 160));
    const plainDoc = await req('POST', `${base}/residency/${plain.body.residentId}/id-document`, { headers: officer, body: { credential: plain.body.credentialJwt } });
    check('  no ID document is printed where none is configured', plainDoc.status === 404);
    const plainCapture = await req('GET', `${base}/residency/${plain.body.residentId}/capture`, { headers: officer });
    check('  and its capture reads as empty', plainCapture.status === 200 && Object.keys(plainCapture.body.attributes).length === 0 && plainCapture.body.portrait === null);

    // --- Enrolment with a declared capture ------------------------------------------------
    const anonymous = await issue('ZZ', HELD_5, { attributes: { ward: 'W1' } }, {});
    check('enrolment still needs an operator', anonymous.status === 401);
    const missing = await issue('ZZ', HELD_5, { attributes: { occupation: 'Farmer' } });
    check('a required attribute that is missing is a 400 naming it', missing.status === 400 && missing.body.error === 'ENROLMENT_ATTRIBUTE_REQUIRED' && missing.body.field === 'ward', missing.text.slice(0, 160));
    const undeclared = await issue('ZZ', HELD_5, { attributes: { ward: 'W1', religion: 'x' } });
    check('an undeclared attribute is a 400 naming it', undeclared.status === 400 && undeclared.body.field === 'religion');
    const wrongLevel = await issue('ZZ', HELD_5, { attributes: { ward: 'DX' } });
    check('a unit of the wrong level is a 400', wrongLevel.status === 400 && wrongLevel.body.error === 'ENROLMENT_ATTRIBUTE_INVALID');
    const nested = await issue('ZZ', HELD_5, { attributes: { ward: { code: 'W1' } } });
    check('a value that is not text is refused by the validation pipe', nested.status === 400);
    const nobody = await req('GET', `${base}/residency/ZZ-NOBODY/capture`, { headers: officer });
    check('  and none of those enrolled anybody', nobody.status === 404);

    const enrolled = await issue('ZZ', HELD_2, {
      attributes: { ward: 'W1', occupation: 'Farmer', pollingUnit: 'PU-002' },
      portrait: { mime: 'image/jpeg', data: PORTRAIT },
    });
    check('enrolment with a declared capture and a 150 kB photograph succeeds', enrolled.status === 201 && enrolled.body.status === 'issued', `${enrolled.status} ${enrolled.text.slice(0, 200)}`);
    const residentId = enrolled.body.residentId;
    const credential = enrolled.body.credentialJwt;
    const claims = JSON.parse(Buffer.from(credential.split('.')[1], 'base64url').toString('utf8'));
    const claimsText = JSON.stringify(claims);
    check('  nothing captured is in the credential', !/"ward"|"occupation"|"pollingUnit"|Farmer|PU-002/.test(claimsText) && !claimsText.includes(PORTRAIT.slice(0, 64)));
    check('  nor in the response beside it', !/"occupation"|Farmer/.test(JSON.stringify(enrolled.body.record)));

    // The allowance is for two routes. The same body anywhere else meets the general limit.
    const elsewhere = await req('POST', `${base}/residency/verify`, { body: { credential, padding: PORTRAIT } });
    check('a body that size is refused on every other route', elsewhere.status === 413, String(elsewhere.status));

    // --- Reading and correcting -----------------------------------------------------------
    const unauth = await req('GET', `${base}/residency/${residentId}/capture`);
    check('reading a capture needs an operator', unauth.status === 401);
    const read = await req('GET', `${base}/residency/${residentId}/capture`, { headers: officer });
    check('a registrar reads what was captured', read.status === 200 && read.body.attributes.ward === 'W1' && read.body.attributes.occupation === 'Farmer' && read.body.attributes.pollingUnit === 'PU-002', read.text.slice(0, 200));
    check('  the photograph survived the database, byte for byte', read.body.portrait && read.body.portrait.data === PORTRAIT && read.body.portrait.mime === 'image/jpeg');
    check('  with its legal basis on the row', read.body.portrait && read.body.portrait.legalBasisRef === 'DEMO-DPA-1');

    const corrected = await req('PUT', `${base}/residency/${residentId}/capture`, { headers: officer, body: { attributes: { occupation: 'Trader' } } });
    check('a correction changes one field', corrected.status === 200 && corrected.body.attributes.occupation === 'Trader', corrected.text.slice(0, 200));
    check('  leaves the others, and does not need the required one again', corrected.body.attributes.ward === 'W1' && corrected.body.attributes.pollingUnit === 'PU-002');
    check('  and does not hand the photograph back', corrected.body.portrait && corrected.body.portrait.data === undefined && corrected.body.portrait.mime === 'image/jpeg');
    const badCorrection = await req('PUT', `${base}/residency/${residentId}/capture`, { headers: officer, body: { attributes: { pollingUnit: 'PU-999' } } });
    check('a correction outside the declared values is a 400', badCorrection.status === 400 && badCorrection.body.field === 'pollingUnit');
    const extra = await req('PUT', `${base}/residency/${residentId}/capture`, { headers: officer, body: { attributes: {}, notes: 'x' } });
    check('an undeclared property on the request is a 400', extra.status === 400);

    // --- The printed document -------------------------------------------------------------
    const doc = await req('POST', `${base}/residency/${residentId}/id-document`, { headers: officer, body: { credential } });
    check('the ID document is an SVG', doc.status === 200 && /image\/svg\+xml/.test(doc.headers['content-type']) && doc.text.startsWith('<svg'), `${doc.status} ${doc.text.slice(0, 120)}`);
    check('  printing the declared fields, corrected, a unit by its name', doc.text.includes('>First Ward<') && !doc.text.includes('>W1<') && doc.text.includes('>Trader<') && doc.text.includes('Property of Demoland'));
    check('  the portrait, and a QR', doc.text.includes('data:image/jpeg;base64,') && /<path d="M\d+ \d+h1v1h-1z/.test(doc.text));
    const docUnauth = await req('POST', `${base}/residency/${residentId}/id-document`, { body: { credential } });
    check('printing needs an operator', docUnauth.status === 401);
    const other = await issue('ZZ', HELD_3, { attributes: { ward: 'W1' } });
    const foreign = await req('POST', `${base}/residency/${residentId}/id-document`, { headers: officer, body: { credential: other.body.credentialJwt } });
    check('another resident\'s credential is not printed on this one\'s document', foreign.status === 400 && foreign.body.error === 'CREDENTIAL_NOT_THIS_RESIDENT', foreign.text.slice(0, 160));
    const forged = await req('POST', `${base}/residency/${residentId}/id-document`, { headers: officer, body: { credential: `${credential.slice(0, -6)}AAAAAA` } });
    check('a credential that does not verify is not printed', forged.status === 400 && forged.body.error === 'CREDENTIAL_NOT_VALID', forged.text.slice(0, 160));

    // --- The same document as PDF --------------------------------------------------------------
    const pdfResident = await issue('XX', HELD_6);
    const pdfDoc = await req('POST', `${base}/residency/${pdfResident.body.residentId}/id-document`, { headers: officer, body: { credential: pdfResident.body.credentialJwt } });
    check('a jurisdiction that prints PDF is served a PDF', pdfDoc.status === 200 && /application\/pdf/.test(pdfDoc.headers['content-type']) && pdfDoc.text.startsWith('%PDF-'), `${pdfDoc.status} ${pdfDoc.headers['content-type']} ${pdfDoc.text.slice(0, 80)}`);
    check('  with a font embedded', /FontFile2|FontFile3/.test(pdfDoc.text));
    check('  named for the resident, to be shown and not downloaded blind', /inline; filename="id-document-/.test(pdfDoc.headers['content-disposition'] || ''));

    // --- The statistics export ------------------------------------------------------------
    const stats = await req('GET', `${base}/admin/statistics`, { headers: officer });
    check('the statistics export has no field for a capture', stats.status === 200 && !/ward|occupation|pollingUnit|portrait/i.test(stats.text), stats.text.slice(0, 200));

    // --- Removing ---------------------------------------------------------------------------
    const removed = await req('DELETE', `${base}/residency/${residentId}/capture/portrait`, { headers: officer });
    check('a registrar can remove the photograph', removed.status === 200 && removed.body.removed === true, removed.text);
    const afterRemoval = await req('GET', `${base}/residency/${residentId}/capture`, { headers: officer });
    check('  and the rest of the capture stays', afterRemoval.body.portrait === null && afterRemoval.body.attributes.ward === 'W1');
    const again = await req('DELETE', `${base}/residency/${residentId}/capture/portrait`, { headers: officer });
    check('  removing one that is not there is a 404', again.status === 404);
    const docNoPortrait = await req('POST', `${base}/residency/${residentId}/id-document`, { headers: officer, body: { credential } });
    check('  and the document is then printed without it', docNoPortrait.status === 200 && !docNoPortrait.text.includes('data:image/jpeg'));

    const third = await issue('ZZ', HELD_4, { attributes: { ward: 'W1' }, portrait: { mime: 'image/jpeg', data: SMALL_PORTRAIT } });
    const erase = await req('POST', `${base}/residency/${third.body.residentId}/erase`, { headers: officer, body: { reason: 'erasure request' } });
    check('erasing a resident succeeds', erase.status === 201 && erase.body.status === 'erased', erase.text.slice(0, 160));
    const { PrismaService } = require('../dist/prisma/prisma.service');
    const rows = await app.get(PrismaService).enrolmentCapture.count({ where: { residentId: third.body.residentId } });
    check('  and deletes their capture row, photograph included', rows === 0, String(rows));

    // --- The audit trail --------------------------------------------------------------------
    const audit = await req('GET', `${base}/audit?limit=500`, { headers: officer });
    const events = (audit.body && audit.body.events) || [];
    const actions = new Set(events.map((e) => e.action));
    check('reads, writes, removals and prints are each in the audit log', ['enrolment.capture.read', 'enrolment.capture.write', 'enrolment.capture.portrait.remove', 'residency.id-document.render'].every((a) => actions.has(a)), [...actions].join(','));
    const issuance = events.find((e) => e.action === 'residency.issue' && e.target === residentId);
    check('  the enrolment names which fields were captured', !!issuance && JSON.stringify(issuance.metadata.captured.slice().sort()) === '["occupation","pollingUnit","portrait","ward"]', issuance && JSON.stringify(issuance.metadata));
    const write = events.find((e) => e.action === 'enrolment.capture.write' && e.outcome === 'success');
    check('  a correction names the field it changed', !!write && write.metadata.fields.join() === 'occupation');
    check('  and no value or photograph reached the audit log', !/Farmer|Trader|PU-002/.test(audit.text) && !audit.text.includes(PORTRAIT.slice(0, 64)));
    check('  a refused print is recorded with why', events.some((e) => e.action === 'residency.id-document.render' && e.outcome === 'failure' && e.metadata.reason === 'CREDENTIAL_NOT_THIS_RESIDENT'));
    const chain = await req('GET', `${base}/audit/verify`, { headers: officer });
    check('  the audit chain is intact', chain.status === 200 && chain.body.ok === true, chain.text.slice(0, 160));
  } finally {
    await app.close();
    rmSync(cfgDir, { recursive: true, force: true });
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
