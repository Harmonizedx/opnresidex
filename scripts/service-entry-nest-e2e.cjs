// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * A service sends an unenrolled person in, a face match is demanded of them, and a second
 * service holds a bar they do not reach -- over HTTP, against the real NestJS application on
 * a real PostgreSQL (ADR-0019 sections 3 and 8).
 *
 * The smoke suites prove the engine and the provider's grant handling. This proves what only
 * exists once the real controller is serving the real pages: that the hand-in is an ordinary
 * authorization request and nothing in it names the applicant, that the enrolment routes on
 * a sign-in page exist only for a service the jurisdiction listed, that the applicant comes
 * back signed in at the redirect URI the service registered, that a capture reaches the
 * biometric authority and neither the audit log nor the register, and that a resident below a
 * service's minimum is signed in, told why, and not given that service's scope.
 *
 * Run by scripts/run-sso-nest-e2e.sh on the same ephemeral database as the other suites.
 */
require('reflect-metadata');
const http = require('node:http');
const { writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash, randomBytes } = require('node:crypto');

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

const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

class CookieJar {
  constructor() {
    this.jar = new Map();
  }
  store(headers) {
    for (const line of headers['set-cookie'] ?? []) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  header() {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

function req(method, url, jar, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = { ...opts.headers };
    const cookie = jar ? jar.header() : '';
    if (cookie) headers.cookie = cookie;
    const body = opts.json !== undefined ? JSON.stringify(opts.json) : opts.body;
    if (body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(body));
      headers['content-type'] = opts.json !== undefined ? 'application/json' : headers['content-type'] ?? 'application/x-www-form-urlencoded';
    }
    const r = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers },
      (res) => {
        if (jar) jar.store(res.headers);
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
          resolve({ status: res.statusCode, headers: res.headers, text, body: json, location: res.headers.location });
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
const APPLICANT = '66600022202';
const SECOND = '66600022204';
const DESK = 'Demoland enrolment office, Main Street, weekdays 8 to 4';

const CLINIC = { id: 'clinic', secret: 'clinic-secret-for-tests', redirect: 'http://localhost:4101/callback' };
const SUBSIDY = { id: 'subsidy', secret: 'subsidy-secret-for-tests', redirect: 'http://localhost:4102/callback' };
const PERMITS = { id: 'permits', secret: 'permits-secret-for-tests', redirect: 'http://localhost:4103/callback' };

async function main() {
  const cfgDir = mkdtempSync(join(tmpdir(), 'ors-entry-e2e-cfg-'));
  writeFileSync(
    join(cfgDir, 'zz.yaml'),
    `countryCode: ZZ
countryName: Demoland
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
  issuerDid: did:web:id.demoland.example
  issuerName: Demoland Residency Authority
  type: StateResidencyCredential
  validityDays: 365
  context: [https://www.w3.org/ns/credentials/v2]
  appealPath: 'Demoland Residency Authority, Appeals Desk'
enrolment:
  deskPath: '${DESK}'
  selfService:
    enabled: true
    attemptsPerIdentifierPerDay: 10
    faceMatch: required
    entryPoints: [clinic, subsidy]
biometric:
  provider: MOCK
  source: demo-abis
subnationalUnits:
  - { code: DX, name: Demo District, parent: ZZ, level: state }
oidc:
  subjectType: pairwise
  relyingParties:
    - clientId: clinic
      name: Demoland Clinic
      sector: health
      redirectUris: [${CLINIC.redirect}]
    - clientId: subsidy
      name: Demoland Subsidy Programme
      sector: subsidy
      redirectUris: [${SUBSIDY.redirect}]
      minimumResidenceLevel: RAL2
    - clientId: permits
      name: Demoland Permits Office
      sector: permits
      redirectUris: [${PERMITS.redirect}]
`,
  );
  process.env.NODE_ENV = 'test';
  process.env.COUNTRY_CONFIG_DIR = cfgDir;
  process.env.SUBJECT_PEPPER = 'entry-e2e-subject-pepper';
  process.env.ISSUER_KEY_BACKEND = 'dev';
  process.env.OIDC_COOKIE_SECRET = 'entry-e2e-cookie-secret-0123456789';
  process.env.ADMIN_API_KEY = 'entry-e2e-admin-key';
  process.env.PUBLIC_BASE_URL = 'http://localhost:8080';
  process.env.CLINIC_CLIENT_SECRET = CLINIC.secret;
  process.env.SUBSIDY_CLIENT_SECRET = SUBSIDY.secret;
  process.env.PERMITS_CLIENT_SECRET = PERMITS.secret;
  process.env.SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE = '100';
  const admin = { 'x-admin-key': process.env.ADMIN_API_KEY };

  const { NestFactory } = require('@nestjs/core');
  const { json, urlencoded } = require('express');
  const { AppModule } = require('../dist/app.module');
  const { OIDC_PROVIDER } = require('../dist/sso/oidc.module');
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false });
  app.use(json());
  app.use(urlencoded({ extended: false }));
  app.use('/oidc', app.get(OIDC_PROVIDER).callback());
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');

  /** Follow redirects, stopping before an interaction page or the service's callback. */
  const followToStop = async (start, jar, redirect) => {
    let res = start;
    let hops = 0;
    while (res.location && hops++ < 15) {
      const next = new URL(res.location, base).toString();
      if (next.startsWith(redirect) || new URL(next).pathname.startsWith('/interaction/')) return res;
      res = await req('GET', next, jar);
    }
    return res;
  };
  const uidOf = (loc) => new URL(loc, base).pathname.split('/')[2];

  /** The hand-in: an ordinary authorization request from a service. Returns the interaction. */
  const handIn = async (client, jar, scope) => {
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const authUrl =
      `${base}/oidc/auth?client_id=${client.id}&response_type=code&scope=${encodeURIComponent(scope)}` +
      `&redirect_uri=${encodeURIComponent(client.redirect)}&code_challenge=${challenge}&code_challenge_method=S256&state=st`;
    const stop = await followToStop(await req('GET', authUrl, jar), jar, client.redirect);
    return { verifier, authUrl, uid: stop.location ? uidOf(stop.location) : '', stop };
  };
  /** After sign-in: follow to consent, read the page, confirm, and exchange the code. */
  const consentAndTokens = async (client, jar, returnTo, verifier) => {
    const toConsent = await followToStop(await req('GET', new URL(returnTo, base).toString(), jar), jar, client.redirect);
    const uid = uidOf(toConsent.location);
    const page = await req('GET', `${base}/interaction/${uid}`, jar);
    const confirmed = await req('POST', `${base}/interaction/${uid}/confirm`, jar, { body: '' });
    const end = await followToStop(confirmed, jar, client.redirect);
    const cb = new URL(end.location ?? 'http://invalid');
    const basic = Buffer.from(`${client.id}:${client.secret}`).toString('base64');
    const tokenRes = await req('POST', `${base}/oidc/token`, jar, {
      headers: { authorization: `Basic ${basic}` },
      body: `grant_type=authorization_code&code=${cb.searchParams.get('code')}&redirect_uri=${encodeURIComponent(client.redirect)}&code_verifier=${verifier}`,
    });
    const tokens = tokenRes.body || {};
    const idToken = tokens.id_token ? JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8')) : {};
    return { page, callback: end.location ?? '', code: cb.searchParams.get('code'), status: tokenRes.status, tokens, idToken };
  };

  console.log('\n== A service sends a person in, and another sets a bar (real NestJS app + Postgres) ==\n');
  try {
    // --- The hand-in is an ordinary authorization request ---------------------------------
    const jar = new CookieJar();
    const entry = await handIn(CLINIC, jar, 'openid profile health');
    check('a listed service starts an ordinary sign-in', !!entry.uid, String(entry.stop.status));
    check('  the hand-in names no person, unit or evidence', !/nationalId|subnationalUnit|binding|residence/i.test(entry.authUrl));
    const loginPage = await req('GET', `${base}/interaction/${entry.uid}`, jar);
    check('its sign-in page offers enrolment', loginPage.status === 200 && loginPage.text.includes('id="pane-enrol"'));
    check('  with a photo field, because the jurisdiction requires a face match', loginPage.text.includes('id="enrol-face"'));
    check('  under a policy that allows no inline script', /script-src 'nonce-[^']+'/.test(String(loginPage.headers['content-security-policy'])) && !/unsafe-inline/.test(String(loginPage.headers['content-security-policy'])));

    // --- A service that is not listed cannot start the journey ---------------------------
    const otherJar = new CookieJar();
    const other = await handIn(PERMITS, otherJar, 'openid permits');
    const otherPage = await req('GET', `${base}/interaction/${other.uid}`, otherJar);
    check('a service the jurisdiction did not list has no enrolment on its page', otherPage.status === 200 && !/enrol/i.test(otherPage.text));
    const otherStart = await req('POST', `${base}/interaction/${other.uid}/enrol/start`, otherJar, {
      json: { subnationalUnit: 'DX', identifiers: { nationalId: APPLICANT } },
    });
    check('  and its interaction cannot reach the enrolment routes', otherStart.status === 404, String(otherStart.status));
    const noCookie = await req('POST', `${base}/interaction/${entry.uid}/enrol/start`, new CookieJar(), {
      json: { subnationalUnit: 'DX', identifiers: { nationalId: APPLICANT } },
    });
    check('  nor can a caller without the interaction', noCookie.status === 404, String(noCookie.status));

    // --- The request cannot carry what an operator would have vouched for ------------------
    const enrolStart = (uid, j, nationalId, extra = {}) =>
      req('POST', `${base}/interaction/${uid}/enrol/start`, j, { json: { subnationalUnit: 'DX', identifiers: { nationalId }, ...extra } });
    const enrolComplete = (uid, j, reference, nationalId, extra = {}) =>
      req('POST', `${base}/interaction/${uid}/enrol/complete`, j, { json: { reference, identifiers: { nationalId, otp: CODE }, ...extra } });

    const withBinding = await enrolStart(entry.uid, jar, APPLICANT, { binding: { method: 'attended_comparison' } });
    check('a start carrying a binding is a 400', withBinding.status === 400, String(withBinding.status));
    const withClient = await enrolStart(entry.uid, jar, APPLICANT, { clientId: 'subsidy', redirectUri: 'https://evil.example/cb' });
    check('  so is one naming a service or a return address', withClient.status === 400, String(withClient.status));

    // --- No capture: refused, with a desk ------------------------------------------------
    const s1 = await enrolStart(entry.uid, jar, APPLICANT);
    check('the applicant starts, and is told only that a code was sent', s1.status === 200 && typeof s1.body.reference === 'string' && !s1.text.includes(APPLICANT), s1.text.slice(0, 160));
    const withFlag = await enrolComplete(entry.uid, jar, s1.body.reference, APPLICANT, { livenessChecked: true, matched: true });
    check('a completion claiming its own match or liveness is a 400, not accepted with it dropped', withFlag.status === 400, String(withFlag.status));
    const noFace = await enrolComplete(entry.uid, jar, s1.body.reference, APPLICANT);
    check(
      'with the right code and no photo, the applicant is refused',
      noFace.status === 200 && noFace.body.status === 'refused' && noFace.body.reason === 'SELF_SERVICE_FACE_MATCH_UNAVAILABLE',
      noFace.text.slice(0, 200),
    );
    check('  and told where an officer will see them', noFace.body.desk === DESK, String(noFace.body.desk));
    check('  with a reference, an appeal path and a review path', !!noFace.body.reference && !!noFace.body.appealPath && !!(noFace.body.humanReview && noFace.body.humanReview.path));
    check('  nobody was signed in', noFace.body.returnTo === undefined);

    const s2 = await enrolStart(entry.uid, jar, APPLICANT);
    const still = await enrolComplete(entry.uid, jar, s2.body.reference, APPLICANT, { faceCapture: `match:${APPLICANT}` });
    check('a photo the authority matched without checking liveness is refused the same way', still.body.status === 'refused' && still.body.reason === 'SELF_SERVICE_FACE_MATCH_UNAVAILABLE', still.text.slice(0, 160));

    // --- A live match: enrolled, signed in, returned to the registered address -------------
    const s3 = await enrolStart(entry.uid, jar, APPLICANT);
    const CAPTURE = `live-match:${APPLICANT}`;
    const done = await enrolComplete(entry.uid, jar, s3.body.reference, APPLICANT, { faceCapture: CAPTURE, residenceSince: '2020-01-01' });
    check('with the code and a live match, the applicant is enrolled and signed in', done.status === 200 && done.body.status === 'signed_in' && done.body.enrolment === 'issued', done.text.slice(0, 200));
    check('  the answer carries no credential and no record', done.body.credential === undefined && done.body.record === undefined);
    const clinicTokens = await consentAndTokens(CLINIC, jar, done.body.returnTo, entry.verifier);
    check('they arrive back at the redirect URI the service registered', clinicTokens.callback.startsWith(CLINIC.redirect) && !!clinicTokens.code, clinicTokens.callback);
    check('  and the service receives tokens', clinicTokens.status === 200 && typeof clinicTokens.tokens.id_token === 'string', `${clinicTokens.status}`);
    check('  with its sector scope: it declared no bar', String(clinicTokens.tokens.scope).split(' ').includes('health'), String(clinicTokens.tokens.scope));
    check('  the sign-in is recorded as the source\'s one-time code, with the face match beside it', Array.isArray(clinicTokens.idToken.amr) && clinicTokens.idToken.amr.includes('otp') && clinicTokens.idToken.amr.includes('bio'), JSON.stringify(clinicTokens.idToken.amr));
    check('  and it is not told the residence level', clinicTokens.idToken.residence_level === undefined);
    check('  the consent page it saw had no notice of anything withheld', !/will not be given/.test(clinicTokens.page.text));

    // --- The register and the audit trail ------------------------------------------------
    const audit = await req('GET', `${base}/audit?limit=500`, null, { headers: admin });
    const events = (audit.body && audit.body.events) || [];
    const issued = events.find((e) => e.action === 'enrolment.self.complete' && e.metadata && e.metadata.status === 'issued');
    const residentId = issued && issued.target;
    check('the enrolment is audited to the applicant, naming the service that sent them', !!issued && issued.actor === 'applicant' && issued.metadata.entryPoint === 'clinic' && issued.metadata.channel === 'self_service');
    check('  with the face match verdict and its authority', !!issued && issued.metadata.faceMatch && issued.metadata.faceMatch.matched === true && issued.metadata.faceMatch.source === 'demo-abis', JSON.stringify(issued && issued.metadata.faceMatch));
    const refusedEvents = events.filter((e) => e.action === 'enrolment.self.complete' && e.metadata && e.metadata.status === 'refused');
    check('  each refusal keeps why the match was not passed', refusedEvents.some((e) => e.metadata.faceMatch && e.metadata.faceMatch.reason === 'NO_CAPTURE') && refusedEvents.some((e) => e.metadata.faceMatch && e.metadata.faceMatch.reason === 'LIVENESS_NOT_ATTESTED'));
    check('  no capture, identifier or code reached the audit log', !audit.text.includes('live-match:') && !audit.text.includes(`match:${APPLICANT}`) && !audit.text.includes(APPLICANT) && !audit.text.includes(`"${CODE}"`));
    const relationship = await req('GET', `${base}/residency/${residentId}/relationship`, null, { headers: admin });
    check('the record keeps the source\'s authentication as its binding, and the match beside it', relationship.status === 200 && JSON.stringify(relationship.body).includes('binding:face_match:demo-abis:liveness') && JSON.stringify(relationship.body).includes('binding:authoritative_authentication'), relationship.text.slice(0, 300));
    check('  and not the capture', !relationship.text.includes('live-match:'));

    // --- A service with a bar the resident does not reach --------------------------------
    //
    // The same person arrives at the subsidy programme. They are already enrolled, so the
    // enrolment step tells them so -- only after they have proved who they are -- and signs
    // them in. Self-enrolment gave them no attested residence, and this service needs RAL2.
    const sJar = new CookieJar();
    const sEntry = await handIn(SUBSIDY, sJar, 'openid profile subsidy');
    const s4 = await enrolStart(sEntry.uid, sJar, APPLICANT);
    const back = await enrolComplete(sEntry.uid, sJar, s4.body.reference, APPLICANT, { faceCapture: CAPTURE });
    check('an enrolled resident coming through a second service is signed in, not enrolled twice', back.body.status === 'signed_in' && back.body.enrolment === 'exists', back.text.slice(0, 200));
    const subsidyTokens = await consentAndTokens(SUBSIDY, sJar, back.body.returnTo, sEntry.verifier);
    check('the consent page says this service\'s access is withheld', /will not be given access to Subsidy services/.test(subsidyTokens.page.text), subsidyTokens.page.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300));
    check('  what the service requires, and what the record shows', subsidyTokens.page.text.includes('(RAL2)') && /\(RAL[01]\)/.test(subsidyTokens.page.text));
    check('  and where the level is raised', subsidyTokens.page.text.includes(DESK.replace(/,/g, ',')));
    check('the sign-in still completes', subsidyTokens.callback.startsWith(SUBSIDY.redirect) && subsidyTokens.status === 200, `${subsidyTokens.status} ${subsidyTokens.callback}`);
    const grantedScope = String(subsidyTokens.tokens.scope).split(' ');
    check('  without the service\'s sector scope', !grantedScope.includes('subsidy'), grantedScope.join(' '));
    check('  and with everything else that was asked for', grantedScope.includes('openid') && grantedScope.includes('profile'), grantedScope.join(' '));
    check('  the service is told the residence level and method', /^RAL[01]$/.test(String(subsidyTokens.idToken.residence_level)) && typeof subsidyTokens.idToken.residence_method === 'string', JSON.stringify(subsidyTokens.idToken));
    const audit2 = await req('GET', `${base}/audit?limit=500`, null, { headers: admin });
    const consentEvent = ((audit2.body && audit2.body.events) || []).find((e) => e.action === 'consent.grant' && e.target === 'subsidy');
    check('  and the consent record says what was withheld, and against what', !!consentEvent && Array.isArray(consentEvent.metadata.withheld) && consentEvent.metadata.withheld.includes('subsidy') && consentEvent.metadata.minimumResidenceLevel === 'RAL2', JSON.stringify(consentEvent && consentEvent.metadata));
    check('  the recorded scopes are the granted ones', !!consentEvent && !consentEvent.metadata.scopes.includes('subsidy'));

    // --- Before ownership, nothing ---------------------------------------------------------
    const pJar = new CookieJar();
    const pEntry = await handIn(CLINIC, pJar, 'openid health');
    const s5 = await enrolStart(pEntry.uid, pJar, SECOND);
    const wrongCode = await req('POST', `${base}/interaction/${pEntry.uid}/enrol/complete`, pJar, {
      json: { reference: s5.body.reference, identifiers: { nationalId: SECOND, otp: '000000' }, faceCapture: `live-match:${SECOND}` },
    });
    check('a matching face with a wrong code is not verified, and signs nobody in', wrongCode.status === 200 && wrongCode.text === '{"status":"not_verified"}', wrongCode.text);

    const chain = await req('GET', `${base}/audit/verify`, null, { headers: admin });
    check('the audit chain is intact', chain.status === 200 && chain.body.ok === true, chain.text.slice(0, 120));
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
