// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Adding residence evidence over HTTP, against the real NestJS application on a real
 * PostgreSQL (ADR-0021 s.6).
 *
 * The smoke suite proves the engine. This proves what only exists at this layer: that the
 * route needs a registrar and answers 404 where a jurisdiction has not enabled it, that the
 * validation pipe refuses a request trying to say anything but evidence, that the replaced
 * credential stops verifying and its successor verifies through the same public route any
 * verifier uses, that two officers at once leave one credential standing on a real database,
 * and that the audit trail names the officer and the levels and none of the evidence. Run by
 * scripts/run-sso-nest-e2e.sh on the same ephemeral database as the other suites.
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
          resolve({ status: res.statusCode, body: json, text });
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
const PERSON = ['88800011102', '88800011104', '88800011106', '88800011108', '88800011110'];
const TENANCY_REF = 'TEN-E2E-0042';

const country = (code, name, enabled) => `countryCode: ${code}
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
  proofOfResidence: attestation
  humanReview:
    path: '${name} Residency Authority, Review Desk'
  residence:
    required: false
    targetLevel: RAL2
    acceptedMethods: [authority_attestation, document]
    unitMatchRequired: true
    methodCeiling: { authority_attestation: RAL1, document: RAL2 }
credential:
  issuerDid: did:web:id.${name.toLowerCase()}.example
  issuerName: ${name} Residency Authority
  type: StateResidencyCredential
  validityDays: 365
  context: [https://www.w3.org/ns/credentials/v2]
  appealPath: '${name} Residency Authority, Appeals Desk'
${enabled ? 'enrolment:\n  addEvidence:\n    enabled: true\n' : ''}subnationalUnits:
  - { code: DX, name: Demo District, parent: ${code}, level: state }
  - { code: EX, name: Elsewhere, parent: ${code}, level: state }
`;

async function main() {
  const cfgDir = mkdtempSync(join(tmpdir(), 'ors-evidence-e2e-cfg-'));
  // ZZ lets an officer add evidence. YY is the same jurisdiction with it left off.
  writeFileSync(join(cfgDir, 'yy.yaml'), country('YY', 'Otherland', false));
  writeFileSync(join(cfgDir, 'zz.yaml'), country('ZZ', 'Demoland', true));
  process.env.NODE_ENV = 'test';
  process.env.COUNTRY_CONFIG_DIR = cfgDir;
  process.env.SUBJECT_PEPPER = 'evidence-e2e-subject-pepper';
  process.env.ISSUER_KEY_BACKEND = 'dev';
  process.env.OIDC_COOKIE_SECRET = 'evidence-e2e-cookie-secret-01234';
  process.env.ADMIN_API_KEY = 'evidence-e2e-admin-key';
  process.env.PUBLIC_BASE_URL = 'http://localhost:8080';
  const officer = { 'x-admin-key': process.env.ADMIN_API_KEY };

  const { NestFactory } = require('@nestjs/core');
  const { json, urlencoded } = require('express');
  const { AppModule } = require('../dist/app.module');
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false });
  app.use(json());
  app.use(urlencoded({ extended: false }));
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');

  const enrol = async (countryCode, nationalId, over = {}) => {
    const r = await req('POST', `${base}/residency/issue`, {
      headers: officer,
      body: { countryCode, subnationalUnit: 'DX', identifiers: { nationalId }, ...over },
    });
    if (r.status !== 201 || r.body.status !== 'issued') throw new Error(`could not enrol: ${r.status} ${r.text.slice(0, 200)}`);
    return r.body;
  };
  const now = () => new Date().toISOString();
  const tenancy = (over = {}) => ({ method: 'document', reportedUnit: 'DX', asOf: now(), ref: TENANCY_REF, ...over });
  const attestation = (over = {}) => ({ method: 'authority_attestation', reportedUnit: 'DX', attesterType: 'ward_officer', asOf: now(), ...over });
  const add = (residentId, body, headers = officer) =>
    req('POST', `${base}/residency/${residentId}/residence-evidence`, { headers, body });
  const verify = (credential) => req('POST', `${base}/residency/verify`, { body: { credential } });

  console.log('\n== Adding residence evidence over HTTP (real NestJS app + Postgres) ==\n');
  try {
    // --- Who may, and where -----------------------------------------------------------------
    const elsewhere = await enrol('YY', PERSON[0]);
    const off = await add(elsewhere.residentId, { residenceEvidence: [tenancy()] });
    check('a jurisdiction that has not enabled it answers 404', off.status === 404, `${off.status} ${off.text.slice(0, 120)}`);

    const first = await enrol('ZZ', PERSON[1]);
    check('the person is enrolled at RAL0', first.record.residence.assuranceLevel === 'RAL0');
    const anonymous = await add(first.residentId, { residenceEvidence: [tenancy()] }, {});
    check('the route needs an operator', anonymous.status === 401);
    const nobody = await add('DX-NOPE-NOPE-0', { residenceEvidence: [tenancy()] });
    check('an unknown resident is a 404', nobody.status === 404);

    for (const [label, extra] of [
      ['an identifier', { identifiers: { nationalId: PERSON[1] } }],
      ['a binding', { binding: { method: 'attended_comparison' } }],
      ['a unit', { subnationalUnit: 'EX' }],
      ['an address', { address: { lines: ['1 Somewhere'] } }],
      ['a residence mode', { residenceMode: 'no_fixed_abode' }],
    ]) {
      const r = await add(first.residentId, { residenceEvidence: [tenancy()], ...extra });
      check(`a request that also carries ${label} is a 400`, r.status === 400, String(r.status));
    }
    const noEvidence = await add(first.residentId, {});
    check('a request with no evidence is a 400', noEvidence.status === 400);
    const typed = await add(first.residentId, { residenceEvidence: [{ method: 'address_register_match', reportedUnit: 'DX', asOf: now() }] });
    check('an answer only an outside authority can give is a 400 when typed in', typed.status === 400 && typed.body.error === 'NO_RESIDENCE_EVIDENCE', typed.text.slice(0, 160));
    check('  and none of that replaced anything', (await verify(first.credentialJwt)).body.valid === true);

    // --- Where the level does not rise -----------------------------------------------------
    const otherUnit = await add(first.residentId, { residenceEvidence: [tenancy({ reportedUnit: 'EX' })] });
    check('evidence for another unit changes nothing', otherUnit.status === 200 && otherUnit.body.status === 'unchanged' && otherUnit.body.level === 'RAL0', otherUnit.text.slice(0, 200));
    check('  and returns no credential', otherUnit.body.credentialJwt === undefined);
    check('  and the credential the person holds still verifies', (await verify(first.credentialJwt)).body.valid === true);

    // --- Where it rises -----------------------------------------------------------------------
    const up = await add(first.residentId, { residenceEvidence: [attestation()] });
    check('an attestation raises RAL0 to RAL1', up.status === 200 && up.body.status === 'upgraded' && up.body.from === 'RAL0' && up.body.to === 'RAL1', up.text.slice(0, 200));
    check('  the answer carries the new credential, ACTIVE', typeof up.body.credentialJwt === 'string' && up.body.credentialStatus.status === 'ACTIVE');
    check('  and not the record', up.body.record === undefined);
    const newOk = await verify(up.body.credentialJwt);
    check('the new credential verifies through the public route', newOk.status === 201 && newOk.body.valid === true, newOk.text.slice(0, 160));
    check('  for the same resident', newOk.body.subject && newOk.body.subject.residentId === first.residentId);
    const oldDead = await verify(first.credentialJwt);
    check('the replaced credential no longer verifies', oldDead.body.valid === false, oldDead.text.slice(0, 160));

    const up2 = await add(first.residentId, { residenceEvidence: [tenancy()] });
    check('a document then raises RAL1 to RAL2', up2.status === 200 && up2.body.from === 'RAL1' && up2.body.to === 'RAL2', up2.text.slice(0, 200));
    check('  and replaces the credential again', (await verify(up.body.credentialJwt)).body.valid === false && (await verify(up2.body.credentialJwt)).body.valid === true);

    const status = await req('GET', `${base}/residency/${first.residentId}/credential`);
    check('the status route shows the current credential ACTIVE', status.status === 200 && status.body.credentialStatus.status === 'ACTIVE', status.text.slice(0, 200));
    const previous = status.body.previous || [];
    check('  and each credential it replaced, oldest first', previous.length === 2 && previous.every((p) => p.status === 'REPLACED' && typeof p.supersededBy === 'string') && /RAL0 to RAL1/.test(previous[0].reason) && /RAL1 to RAL2/.test(previous[1].reason), JSON.stringify(previous).slice(0, 240));
    check('  without naming the officer on a route anybody can read', !/operator:|apikey:/.test(JSON.stringify(previous)));
    const untouched = await req('GET', `${base}/residency/${elsewhere.residentId}/credential`);
    check('a record never replaced has no such list', untouched.body.previous === undefined);

    const rel = await req('GET', `${base}/residency/${first.residentId}/relationship`, { headers: officer });
    check('the relationship names an operator as the decider', rel.status === 200 && /^(operator|apikey):/.test(rel.body.relationship.decidedBy), rel.text.slice(0, 200));
    const reg = await req('GET', `${base}/residency/${first.residentId}`, { headers: officer });
    check('the resident id and unit are what they were', reg.body.residentId === first.residentId && reg.body.subnationalUnit === 'DX');

    // --- Who it is not for --------------------------------------------------------------------
    const second = await enrol('ZZ', PERSON[2]);
    const suspended = await req('POST', `${base}/residency/${second.residentId}/relationship/transition`, { headers: officer, body: { status: 'SUSPENDED', reason: 'under review' } });
    check('(a residency is suspended)', suspended.status === 201 || suspended.status === 200, `${suspended.status} ${suspended.text.slice(0, 120)}`);
    const onSuspended = await add(second.residentId, { residenceEvidence: [tenancy()] });
    check('evidence is not added to a suspended residency', onSuspended.status === 400 && onSuspended.body.error === 'RELATIONSHIP_NOT_ACTIVE', onSuspended.text.slice(0, 160));
    check('  and its credential is not replaced', (await req('GET', `${base}/residency/${second.residentId}/credential`)).body.previous === undefined);

    // --- Two officers at once ---------------------------------------------------------------
    const third = await enrol('ZZ', PERSON[3]);
    const [a, b] = await Promise.all([
      add(third.residentId, { residenceEvidence: [tenancy()] }),
      add(third.residentId, { residenceEvidence: [tenancy({ ref: 'TEN-E2E-0043' })] }),
    ]);
    const outcomes = [a, b].map((r) => (r.status === 200 ? r.body.status : `http ${r.status} ${r.text.slice(0, 120)}`)).sort();
    const winners = [a, b].filter((r) => r.status === 200 && r.body.status === 'upgraded');
    // The second request either lost the write (409) or ran after the first had finished and
    // found nothing left to raise. Both leave one credential; two upgrades would not.
    check('two officers at once: exactly one replacement stands', winners.length === 1 && [a, b].some((r) => r.status === 409 || (r.status === 200 && r.body.status === 'unchanged')), outcomes.join(' / '));
    const thirdStatus = await req('GET', `${base}/residency/${third.residentId}/credential`);
    check('  the credential was replaced once', (thirdStatus.body.previous || []).length === 1, JSON.stringify(thirdStatus.body.previous));
    check('  and the one that stands verifies', winners.length === 1 && (await verify(winners[0].body.credentialJwt)).body.valid === true);
    check('  while the one it replaced does not', (await verify(third.credentialJwt)).body.valid === false);

    // --- The audit trail --------------------------------------------------------------------
    const audit = await req('GET', `${base}/audit?limit=500`, { headers: officer });
    const events = ((audit.body && audit.body.events) || []).filter((e) => e.action === 'residency.evidence.add');
    check('every attempt is in the audit log, whatever came of it', ['upgraded', 'unchanged', 'refused'].every((s) => events.some((e) => e.metadata.status === s)), [...new Set(events.map((e) => e.metadata.status))].join(','));
    check('  each is an operator\'s, against the resident', events.every((e) => /^(operator|apikey):/.test(e.actor) && typeof e.target === 'string'));
    const upgrade = events.find((e) => e.metadata.status === 'upgraded' && e.target === first.residentId && e.metadata.to === 'RAL2');
    check('  an upgrade records the levels and the method', !!upgrade && upgrade.metadata.from === 'RAL1' && upgrade.metadata.method === 'document' && upgrade.metadata.methodsOffered.join() === 'document', upgrade && JSON.stringify(upgrade.metadata));
    check('  an attempt that changed nothing says what the evidence reached', events.some((e) => e.metadata.status === 'unchanged' && e.metadata.level === 'RAL0' && e.outcome === 'success'));
    check('  a refused one says why', events.some((e) => e.metadata.status === 'refused' && e.metadata.reason === 'RELATIONSHIP_NOT_ACTIVE' && e.outcome === 'failure'));
    const evidenceEvents = JSON.stringify(events);
    check('  no evidence reference, identifier or credential reached the audit log', ![TENANCY_REF, 'TEN-E2E-0043', ...PERSON, up.body.credentialJwt.slice(0, 40)].some((x) => evidenceEvents.includes(x)) && !/urn:uuid:/.test(evidenceEvents));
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
