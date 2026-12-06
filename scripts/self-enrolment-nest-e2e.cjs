// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Self-enrolment over HTTP, against the real NestJS application on a real PostgreSQL
 * (ADR-0019).
 *
 * The smoke suite proves the engine. This proves the part an applicant's browser actually
 * touches, and the properties that only exist at this layer: that the routes need no
 * operator credential while `POST /residency/issue` still does, that the validation pipe
 * rejects a body carrying a binding or evidence, that a jurisdiction which has not enabled
 * the channel exposes no route, that single use holds on a real database, and that nothing
 * identifying reaches the audit trail. Run by scripts/run-sso-nest-e2e.sh on the same
 * ephemeral database as the other suites.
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

// The mock source holds an identifier whose last digit is even, and "delivers" this code.
const CODE = '123456';
const HELD = '55500011102';
const HELD_2 = '55500011104';
const HELD_3 = '55500011106';
const NOT_HELD = '55500011101';

const country = (code, name, selfService) => `countryCode: ${code}
countryName: ${name}
defaultSubnationalUnit: DX
foundational:
  provider: MOCK
  identifierType: NIN
  inputs:
    - { key: nationalId, label: National ID }
    - { key: otp, label: One-time code, required: false, secret: true }
  assuranceOnSuccess: verified
  authenticatesApplicant: true
residency:
  minAssurance: verified
  proofOfResidence: attestation
  applicantBinding:
    required: true
    acceptedMethods: [authoritative_authentication]
  humanReview:
    path: 'e2e fixture: reconsideration would be requested at the enrolment desk'
    withinDays: 30
credential:
  issuerDid: did:web:id.${name.toLowerCase()}.example
  issuerName: ${name} Residency Authority
  type: StateResidencyCredential
  validityDays: 365
  context: [https://www.w3.org/ns/credentials/v2]
  appealPath: '${name} Residency Authority, Appeals Desk'
${selfService ? 'enrolment:\n  selfService:\n    enabled: true\n    attemptsPerIdentifierPerDay: 3\n' : ''}subnationalUnits:
  - { code: DX, name: Demo District, parent: ${code}, level: state }
`;

async function main() {
  const cfgDir = mkdtempSync(join(tmpdir(), 'ors-self-e2e-cfg-'));
  // ZZ enables the channel. YY is the same jurisdiction with it left off.
  writeFileSync(join(cfgDir, 'yy.yaml'), country('YY', 'Otherland', false));
  writeFileSync(join(cfgDir, 'zz.yaml'), country('ZZ', 'Demoland', true));
  process.env.NODE_ENV = 'test';
  process.env.COUNTRY_CONFIG_DIR = cfgDir;
  process.env.SUBJECT_PEPPER = 'self-e2e-subject-pepper';
  process.env.ISSUER_KEY_BACKEND = 'dev';
  process.env.OIDC_COOKIE_SECRET = 'self-e2e-cookie-secret-0123456789';
  process.env.ADMIN_API_KEY = 'self-e2e-admin-key';
  process.env.PUBLIC_BASE_URL = 'http://localhost:8080';
  // This suite makes more calls from one address in a minute than the route's default
  // allows. The cap asserted below is the per-identifier one, which this does not touch.
  process.env.SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE = '100';
  const admin = { 'x-admin-key': process.env.ADMIN_API_KEY };

  const { NestFactory } = require('@nestjs/core');
  const { json, urlencoded } = require('express');
  const { AppModule } = require('../dist/app.module');
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false });
  app.use(json());
  app.use(urlencoded({ extended: false }));
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');

  const start = (nationalId, over = {}) =>
    req('POST', `${base}/enrolment/self/start`, {
      body: { countryCode: 'ZZ', subnationalUnit: 'DX', identifiers: { nationalId }, ...over },
    });
  const complete = (reference, nationalId, otp = CODE, over = {}) =>
    req('POST', `${base}/enrolment/self/complete`, {
      body: { countryCode: 'ZZ', reference, identifiers: { nationalId, otp }, ...over },
    });
  const mask = (text, reference) => text.split(reference).join('<ref>').replace(/"expiresAt":"[^"]+"/, '"expiresAt":"<t>"');

  console.log('\n== Self-enrolment over HTTP (real NestJS app + Postgres) ==\n');
  try {
    // --- No operator, and the desk route still needs one --------------------------------
    const s1 = await start(HELD);
    check('POST /enrolment/self/start needs no credential', s1.status === 200 && typeof s1.body.reference === 'string', `${s1.status} ${s1.text.slice(0, 160)}`);
    check('  it says a code was sent, and not where', JSON.stringify(s1.body.challenge) === '{"type":"otp"}');
    check('  the identifier does not come back', !s1.text.includes(HELD));

    const deskAnon = await req('POST', `${base}/residency/issue`, {
      body: { countryCode: 'ZZ', subnationalUnit: 'DX', identifiers: { nationalId: HELD } },
    });
    check('POST /residency/issue is still refused without an operator credential', deskAnon.status === 401, String(deskAnon.status));

    // --- The request cannot carry what an operator would have vouched for -----------------
    const withBinding = await complete(s1.body.reference, HELD, CODE, {
      binding: { method: 'attended_comparison' },
    });
    check('a completion carrying a binding is a 400, not accepted with it dropped', withBinding.status === 400, `${withBinding.status} ${withBinding.text.slice(0, 120)}`);
    const withEvidence = await complete(s1.body.reference, HELD, CODE, {
      residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'DX' }],
    });
    check('  so is one carrying residence evidence', withEvidence.status === 400);
    const withMode = await complete(s1.body.reference, HELD, CODE, { residenceMode: 'no_fixed_abode' });
    check('  and a residence mode, an offline flag, a decider', withMode.status === 400);
    const startWithBinding = await start(HELD_3, { binding: { method: 'attended_comparison' } });
    check('  and a start carrying one', startWithBinding.status === 400);

    // --- Enrolment ------------------------------------------------------------------------
    const done = await complete(s1.body.reference, HELD, CODE, { phone: '+2348011122233' });
    check('completing with the code issues (the rejected bodies did not spend the reference)', done.status === 200 && done.body.status === 'issued', `${done.status} ${done.text.slice(0, 200)}`);
    const residentId = done.body.residentId;
    check('  with a credential and a resident id, and no record internals', typeof done.body.credential === 'string' && !!residentId && done.body.record === undefined);

    const verified = await req('POST', `${base}/residency/verify`, { body: { credential: done.body.credential } });
    check('  the credential verifies', verified.status === 201 && verified.body.valid === true, `${verified.status} ${verified.text.slice(0, 160)}`);
    const subject = verified.body.subject || {};
    check('  it states the source authenticated the owner', subject.applicantBinding && subject.applicantBinding.method === 'authoritative_authentication', JSON.stringify(subject.applicantBinding));
    check('  and does not claim a desk attested residence', subject.proofOfResidence === 'selfDeclared', String(subject.proofOfResidence));

    const lookup = await req('GET', `${base}/residency/${residentId}`, { headers: admin });
    check('  the record is on the register', lookup.status === 200 && lookup.body.subnationalUnit === 'DX' && lookup.body.provisional === false);

    const replay = await complete(s1.body.reference, HELD);
    check('the same reference a second time is not verified', replay.status === 200 && replay.body.status === 'not_verified', replay.text);

    // --- A caller who has proved nothing learns nothing -----------------------------------
    const sKnown = await start(HELD_2);
    const sUnknown = await start(NOT_HELD);
    check(
      'a start for an identifier the source does not hold answers exactly as a real one',
      sKnown.status === sUnknown.status && mask(sKnown.text, sKnown.body.reference) === mask(sUnknown.text, sUnknown.body.reference),
      `${mask(sKnown.text, sKnown.body.reference)} vs ${mask(sUnknown.text, sUnknown.body.reference)}`,
    );

    const decoy = await complete(sUnknown.body.reference, NOT_HELD);
    const never = await complete('never-issued-reference-000000', HELD_2);
    const wrongCode = await complete(sKnown.body.reference, HELD_2, '000000');
    const spent = await complete(sKnown.body.reference, HELD_2);
    const answers = [replay, decoy, never, wrongCode, spent].map((r) => `${r.status} ${r.text}`);
    check('every failure before ownership is byte-identical', new Set(answers).size === 1, [...new Set(answers)].join(' | '));
    check('  and is {"status":"not_verified"} and nothing more', answers[0] === '200 {"status":"not_verified"}', answers[0]);

    // --- Already enrolled, told only to the owner ------------------------------------------
    const sAgain = await start(HELD);
    const again = await complete(sAgain.body.reference, HELD);
    check('the owner, enrolling again, is told they are enrolled', again.body.status === 'exists' && again.body.residentId === residentId, again.text);

    // --- The per-identifier cap -----------------------------------------------------------
    // HELD has had two starts. One more is served, the next is not.
    const third = await start(HELD);
    const fourth = await start(HELD);
    check('the cap is per identifier: the fourth start in a day is a 429', third.status === 200 && fourth.status === 429, `${third.status},${fourth.status}`);
    check('  and says it is the identifier allowance, not the address', /IDENTIFIER_ATTEMPTS_EXCEEDED/.test(fourth.text), fourth.text);

    // --- A jurisdiction that has not enabled it exposes no route --------------------------
    const disabled = await req('POST', `${base}/enrolment/self/start`, {
      body: { countryCode: 'YY', subnationalUnit: 'DX', identifiers: { nationalId: HELD } },
    });
    const unserved = await req('POST', `${base}/enrolment/self/start`, {
      body: { countryCode: 'QQ', subnationalUnit: 'DX', identifiers: { nationalId: HELD } },
    });
    check('a jurisdiction with the channel off answers 404', disabled.status === 404, String(disabled.status));
    check('  exactly as a country this deployment does not serve', disabled.text === unserved.text && unserved.status === 404);
    const disabledComplete = await req('POST', `${base}/enrolment/self/complete`, {
      body: { countryCode: 'YY', reference: 'never-issued-reference-000000', identifiers: { nationalId: HELD, otp: CODE } },
    });
    check('  on both routes', disabledComplete.status === 404);

    // --- Audit ------------------------------------------------------------------------------
    const audit = await req('GET', `${base}/audit?limit=500`, { headers: admin });
    const events = (audit.body && audit.body.events) || [];
    const self = events.filter((e) => e.action.startsWith('enrolment.self.'));
    check('both steps are in the audit log', self.some((e) => e.action === 'enrolment.self.start') && self.some((e) => e.action === 'enrolment.self.complete'));
    check('  attributed to the applicant, never an operator', self.length > 0 && self.every((e) => e.actor === 'applicant'), [...new Set(self.map((e) => e.actor))].join(','));
    check('  naming the channel', self.every((e) => e.metadata && e.metadata.channel === 'self_service'));
    const issuedEvent = self.find((e) => e.action === 'enrolment.self.complete' && e.outcome === 'success' && e.metadata.status === 'issued');
    check('  the issued enrolment names its resident and binding method', !!issuedEvent && issuedEvent.target === residentId && issuedEvent.metadata.bindingMethod === 'authoritative_authentication');
    const failures = self.filter((e) => e.action === 'enrolment.self.complete' && e.metadata.status === 'not_verified');
    check('  a failure before ownership names nobody', failures.length >= 4 && failures.every((e) => !e.target));
    check('  and keeps the reason the response withheld', failures.every((e) => typeof e.metadata.reason === 'string' && e.metadata.reason.length > 0), failures.map((e) => e.metadata.reason).join(','));
    check(
      '  no identifier, code or reference reached the audit log',
      ![HELD, HELD_2, HELD_3, NOT_HELD, s1.body.reference, sKnown.body.reference].some((x) => audit.text.includes(x)) && !audit.text.includes(`"${CODE}"`),
    );
    const chain = await req('GET', `${base}/audit/verify`, { headers: admin });
    check('  the audit chain is intact', chain.status === 200 && chain.body.ok === true, chain.text.slice(0, 120));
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
