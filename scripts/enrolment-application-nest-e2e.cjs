// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Enrolment applications over HTTP, against the real NestJS application on a real PostgreSQL
 * (ADR-0021).
 *
 * The smoke suite proves the engine. This proves what only exists at this layer: which
 * routes need no credential and which need a registrar, that the validation pipe rejects a
 * submission carrying a binding or evidence, that what an officer is shown contains no hash
 * and no contact number, that a jurisdiction which has not enabled applications exposes no
 * route, that two decisions cannot both stand on a real database, and that the audit trail
 * names the right actor at each step and still verifies. Run by scripts/run-sso-nest-e2e.sh
 * on the same ephemeral database as the other suites.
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

/** No credential unless one is passed: these routes are for somebody who has none. */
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

// The mock source holds an identifier whose last digit is even. Here it is a bare lookup,
// as a NIN gateway is: it binds nobody, so an officer has to.
const HELD = '66600011102';
const HELD_2 = '66600011104';
const HELD_3 = '66600011106';
const HELD_4 = '66600011108';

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
  applicantBinding:
    required: true
    acceptedMethods: [attended_comparison]
  residence:
    required: true
    targetLevel: RAL2
    acceptedMethods: [register_declared_residence, authority_attestation]
    unitMatchRequired: true
credential:
  issuerDid: did:web:id.${name.toLowerCase()}.example
  issuerName: ${name} Residency Authority
  type: StateResidencyCredential
  validityDays: 365
  context: [https://www.w3.org/ns/credentials/v2]
  appealPath: '${name} Residency Authority, Appeals Desk'
${enabled ? 'enrolment:\n  applications:\n    enabled: true\n    attemptsPerIdentifierPerDay: 3\n' : ''}subnationalUnits:
  - { code: DX, name: Demo District, parent: ${code}, level: state }
`;

async function main() {
  const cfgDir = mkdtempSync(join(tmpdir(), 'ors-app-e2e-cfg-'));
  // ZZ enables applications. YY is the same jurisdiction with them left off.
  writeFileSync(join(cfgDir, 'yy.yaml'), country('YY', 'Otherland', false));
  writeFileSync(join(cfgDir, 'zz.yaml'), country('ZZ', 'Demoland', true));
  process.env.NODE_ENV = 'test';
  process.env.COUNTRY_CONFIG_DIR = cfgDir;
  process.env.SUBJECT_PEPPER = 'app-e2e-subject-pepper';
  process.env.ISSUER_KEY_BACKEND = 'dev';
  process.env.OIDC_COOKIE_SECRET = 'app-e2e-cookie-secret-0123456789';
  process.env.ADMIN_API_KEY = 'app-e2e-admin-key';
  process.env.PUBLIC_BASE_URL = 'http://localhost:8080';
  // This suite makes more calls from one address in a minute than the applicant routes'
  // default allows. The cap asserted below is the per-identifier one, which this does not touch.
  process.env.APPLICATION_RATE_LIMIT_PER_MINUTE = '100';
  const officer = { 'x-admin-key': process.env.ADMIN_API_KEY };

  const { NestFactory } = require('@nestjs/core');
  const { json, urlencoded } = require('express');
  const { AppModule } = require('../dist/app.module');
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false });
  app.use(json());
  app.use(urlencoded({ extended: false }));
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  const api = `${base}/enrolment/applications`;

  const submit = (nationalId, over = {}) =>
    req('POST', api, { body: { countryCode: 'ZZ', subnationalUnit: 'DX', identifiers: { nationalId }, ...over } });
  const statusOf = (reference) => req('POST', `${api}/status`, { body: { countryCode: 'ZZ', reference } });
  const officerPart = (nationalId, over = {}) => ({
    identifiers: { nationalId },
    binding: { method: 'attended_comparison', ref: 'ward-officer' },
    residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'DX', attesterType: 'ward_officer', asOf: new Date().toISOString() }],
    ...over,
  });

  console.log('\n== Enrolment applications over HTTP (real NestJS app + Postgres) ==\n');
  try {
    // --- The applicant: no credential, claims only ----------------------------------------
    const s1 = await submit(HELD, { residenceSince: '2024-03-01', phone: '+2348011122244' });
    check('POST /enrolment/applications needs no credential', s1.status === 201 && /^APP(-[0-9A-Z]{4}){5}$/.test(s1.body.reference), `${s1.status} ${s1.text.slice(0, 160)}`);
    check('  it answers with a reference, a status and an expiry, and nothing else', JSON.stringify(Object.keys(s1.body).sort()) === '["expiresAt","reference","status"]' && s1.body.status === 'SUBMITTED');
    check('  the identifier does not come back', !s1.text.includes(HELD));

    const withBinding = await submit(HELD_2, { binding: { method: 'attended_comparison' } });
    check('a submission carrying a binding is a 400', withBinding.status === 400, String(withBinding.status));
    const withEvidence = await submit(HELD_2, { residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'DX' }] });
    check('  so is one carrying residence evidence', withEvidence.status === 400);
    const badUnit = await submit(HELD_2, { subnationalUnit: 'QQ' });
    check('  and one naming a unit the jurisdiction has not declared', badUnit.status === 400);

    const st = await statusOf(s1.body.reference);
    check('the holder of the reference reads its status', st.status === 200 && st.body.status === 'SUBMITTED' && JSON.stringify(Object.keys(st.body).sort()) === '["status","updatedAt"]', st.text);
    const stNever = await statusOf('APP-0000-0000-0000-0000-0000');
    check('a reference never issued is answered as an expired application is', stNever.status === 200 && stNever.text === '{"status":"EXPIRED"}', stNever.text);

    // --- The officer: behind the registrar role -------------------------------------------
    const anonList = await req('GET', `${api}?countryCode=ZZ`);
    check('the queue is operator-guarded (401 without a credential)', anonList.status === 401, String(anonList.status));
    const queue = await req('GET', `${api}?countryCode=ZZ&status=SUBMITTED`, { headers: officer });
    check('GET /enrolment/applications lists the queue', queue.status === 200 && queue.body.total === 1 && queue.body.items.length === 1, queue.text.slice(0, 200));
    const found = await req('POST', `${api}/find`, { headers: officer, body: { countryCode: 'ZZ', reference: s1.body.reference.toLowerCase().replace(/-/g, '') } });
    check('an officer finds an application by the reference the applicant reads out', found.status === 200 && found.body.id === queue.body.items[0].id, found.text.slice(0, 160));
    const id = found.body.id;
    check('  what the officer is shown holds the claims', found.body.subnationalUnit === 'DX' && found.body.residenceSince === '2024-03-01' && found.body.hasContact === true);
    check('  and no hash, no contact number, no identifier', !/identifierHash|referenceHash|contactHash|contactCiphertext/.test(found.text) && !found.text.includes('8011122244') && !found.text.includes(HELD));
    const anonFind = await req('POST', `${api}/find`, { body: { countryCode: 'ZZ', reference: s1.body.reference } });
    check('  finding one is operator-guarded too', anonFind.status === 401);

    const taken = await req('POST', `${api}/${id}/review`, { headers: officer, body: {} });
    check('POST /{id}/review takes it up', taken.status === 200 && taken.body.status === 'UNDER_REVIEW' && /^operator:/.test(taken.body.history[1].by), taken.text.slice(0, 200));
    check('  and the applicant sees that', (await statusOf(s1.body.reference)).body.status === 'UNDER_REVIEW');

    const anonApprove = await req('POST', `${api}/${id}/approve`, { body: officerPart(HELD) });
    check('approval is operator-guarded', anonApprove.status === 401, String(anonApprove.status));
    const wrong = await req('POST', `${api}/${id}/approve`, { headers: officer, body: officerPart(HELD_2) });
    check('approving with another identifier is a 409, and changes nothing', wrong.status === 409 && /IDENTIFIER_DOES_NOT_MATCH_APPLICATION/.test(wrong.text) && (await statusOf(s1.body.reference)).body.status === 'UNDER_REVIEW', `${wrong.status} ${wrong.text.slice(0, 120)}`);

    const approved = await req('POST', `${api}/${id}/approve`, { headers: officer, body: officerPart(HELD) });
    check('POST /{id}/approve, with the officer\'s part, issues', approved.status === 200 && approved.body.status === 'approved' && typeof approved.body.credentialJwt === 'string', `${approved.status} ${approved.text.slice(0, 200)}`);
    const residentId = approved.body.residentId;
    check('  the application reads APPROVED and names the resident', approved.body.application.status === 'APPROVED' && approved.body.application.residentId === residentId);
    const verified = await req('POST', `${base}/residency/verify`, { body: { credential: approved.body.credentialJwt } });
    const subject = (verified.body && verified.body.subject) || {};
    check('  the credential verifies', verified.body.valid === true, verified.text.slice(0, 160));
    check('  and records the officer\'s comparison and the ward\'s attestation', subject.applicantBinding && subject.applicantBinding.method === 'attended_comparison' && subject.residence && subject.residence.assuranceLevel === 'RAL2', JSON.stringify({ b: subject.applicantBinding, r: subject.residence }));
    const lookup = await req('GET', `${base}/residency/${residentId}`, { headers: officer });
    check('  the resident is on the register', lookup.status === 200 && lookup.body.subnationalUnit === 'DX');
    check('  the applicant sees APPROVED', (await statusOf(s1.body.reference)).body.status === 'APPROVED');

    const again = await req('POST', `${api}/${id}/approve`, { headers: officer, body: officerPart(HELD) });
    check('a decided application cannot be decided again (409)', again.status === 409 && /APPLICATION_NOT_OPEN/.test(again.text), `${again.status} ${again.text.slice(0, 100)}`);

    // --- Two officers at once -------------------------------------------------------------
    const s2 = await submit(HELD_2);
    const id2 = (await req('POST', `${api}/find`, { headers: officer, body: { countryCode: 'ZZ', reference: s2.body.reference } })).body.id;
    const raced = await Promise.all([
      req('POST', `${api}/${id2}/approve`, { headers: officer, body: officerPart(HELD_2) }),
      req('POST', `${api}/${id2}/approve`, { headers: officer, body: officerPart(HELD_2) }),
    ]);
    const outcomes = raced.map((r) => (r.status === 200 ? r.body.status : `http${r.status}`)).sort();
    check('two approvals at once: one stands, the other is a 409', outcomes.join(',') === 'approved,http409', outcomes.join(','));
    const after2 = await req('GET', `${api}/${id2}`, { headers: officer });
    check('  and the application was moved exactly once', after2.body.history.filter((e) => e.status === 'APPROVED').length === 1);

    // --- Rejection, and asking for more ---------------------------------------------------
    const s3 = await submit(HELD_3);
    const id3 = (await req('POST', `${api}/find`, { headers: officer, body: { countryCode: 'ZZ', reference: s3.body.reference } })).body.id;
    const more = await req('POST', `${api}/${id3}/request-evidence`, { headers: officer, body: { note: 'Bring a tenancy agreement' } });
    check('POST /{id}/request-evidence says what is missing', more.status === 200 && more.body.status === 'EVIDENCE_PENDING', more.text.slice(0, 160));
    check('  the applicant sees EVIDENCE_PENDING', (await statusOf(s3.body.reference)).body.status === 'EVIDENCE_PENDING');
    const badReason = await req('POST', `${api}/${id3}/reject`, { headers: officer, body: { reason: 'they seemed shifty' } });
    check('a rejection reason must be a code, not free text about a person', badReason.status === 400);
    const rejected = await req('POST', `${api}/${id3}/reject`, { headers: officer, body: { reason: 'APPLICANT_DID_NOT_ATTEND' } });
    check('POST /{id}/reject rejects, with a reference and the appeal path', rejected.status === 200 && rejected.body.status === 'rejected' && /^REF-/.test(rejected.body.reference) && /Appeals Desk/.test(rejected.body.appealPath), rejected.text.slice(0, 200));
    const refusal = await req('GET', `${base}/residency/refusals/${rejected.body.reference}`, { headers: officer });
    check('  it is a refusal record like any other, decided by the officer', refusal.status === 200 && /^operator:/.test(refusal.body.decidedBy) && refusal.body.reason === 'APPLICANT_DID_NOT_ATTEND', refusal.text.slice(0, 200));

    // The engine refusing: the officer attests no residence, and the policy requires RAL2.
    const s4 = await submit(HELD_4);
    const id4 = (await req('POST', `${api}/find`, { headers: officer, body: { countryCode: 'ZZ', reference: s4.body.reference } })).body.id;
    const engine = await req('POST', `${api}/${id4}/approve`, { headers: officer, body: officerPart(HELD_4, { residenceEvidence: [] }) });
    check('an approval the policy refuses rejects the application, with a reference', engine.status === 200 && engine.body.status === 'rejected' && /^PROOF_OF_RESIDENCE_BELOW_RAL2/.test(engine.body.reason) && /^REF-/.test(engine.body.reference), engine.text.slice(0, 200));

    // --- Withdrawal, and the per-identifier cap -------------------------------------------
    const s5 = await submit(HELD_4);
    const withdrawn = await req('POST', `${api}/withdraw`, { body: { countryCode: 'ZZ', reference: s5.body.reference } });
    check('the applicant can withdraw with their reference', withdrawn.status === 200 && withdrawn.body.status === 'WITHDRAWN', withdrawn.text);
    const third = await submit(HELD_4);
    const fourth = await submit(HELD_4);
    check('a fourth application for one identifier in a day is a 429', third.status === 201 && fourth.status === 429 && /IDENTIFIER_ATTEMPTS_EXCEEDED/.test(fourth.text), `${third.status},${fourth.status}`);

    // --- A jurisdiction that has not enabled them exposes no route ------------------------
    const disabled = await req('POST', api, { body: { countryCode: 'YY', subnationalUnit: 'DX', identifiers: { nationalId: HELD } } });
    const unserved = await req('POST', api, { body: { countryCode: 'QQ', subnationalUnit: 'DX', identifiers: { nationalId: HELD } } });
    check('a jurisdiction with applications off answers 404', disabled.status === 404 && disabled.text === unserved.text, `${disabled.status} ${unserved.status}`);
    const disabledStatus = await req('POST', `${api}/status`, { body: { countryCode: 'YY', reference: s1.body.reference } });
    const disabledList = await req('GET', `${api}?countryCode=YY`, { headers: officer });
    check('  on the status route and the queue as well', disabledStatus.status === 404 && disabledList.status === 404);

    // --- Audit ------------------------------------------------------------------------------
    const audit = await req('GET', `${base}/audit?limit=500`, { headers: officer });
    const events = ((audit.body && audit.body.events) || []).filter((e) => e.action.startsWith('enrolment.application.'));
    const actions = new Set(events.map((e) => e.action));
    check('every step is in the audit log', ['submit', 'withdraw', 'read', 'review', 'approve', 'reject'].every((a) => actions.has(`enrolment.application.${a}`)), [...actions].join(','));
    check('  a submission is the applicant\'s', events.filter((e) => e.action.endsWith('.submit')).every((e) => e.actor === 'applicant'));
    check('  every decision is an operator\'s', events.filter((e) => /\.(approve|reject|review|read)$/.test(e.action)).every((e) => /^operator:/.test(e.actor)), [...new Set(events.map((e) => e.actor))].join(','));
    const approval = events.find((e) => e.action.endsWith('.approve') && e.metadata.status === 'approved' && e.target === id);
    check('  an approval names the application and the resident it became', !!approval && approval.metadata.residentId === residentId && approval.metadata.bindingMethod === 'attended_comparison');
    check('  the refused approval kept why', events.some((e) => e.action.endsWith('.approve') && e.outcome === 'failure' && e.metadata.reason === 'IDENTIFIER_DOES_NOT_MATCH_APPLICATION'));
    check('  no identifier, contact number or reference reached the audit log', ![HELD, HELD_2, HELD_3, HELD_4, '8011122244', s1.body.reference, s3.body.reference].some((x) => audit.text.includes(x)));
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
