// SPDX-License-Identifier: Apache-2.0
/**
 * Server-rendered HTML for the sign-in and consent steps of the OIDC flow.
 *
 * Kept as a self-contained, build-step-free module: no CDN and no external asset, so the
 * pages work offline/low-bandwidth and can be served by the app itself. A deployment is
 * expected to restyle these, but they are production-shaped, not a stub: responsive,
 * accessible, light/dark, and -- critically -- every interpolated value is HTML-escaped.
 *
 * Why the escaping matters: `client_id`, `scope`, and any error string originate in the
 * OIDC authorize request, which is attacker-controllable. Interpolating them raw (as the
 * earlier reference page did) is a reflected-XSS vector on the very page where a citizen
 * authenticates. Everything user-influenced goes through escapeHtml()/jsString() here.
 *
 * The CSS and JS are inline but NOT inlined blindly: every <style> and <script> carries a
 * per-response nonce, and there is not a single `onclick=`/`onsubmit=` attribute, because
 * event-handler attributes cannot be nonced and are therefore unconditionally blocked by
 * any CSP without `unsafe-inline`. That is what lets the controller serve these under
 * `script-src 'nonce-...'` with no `unsafe-inline` anywhere -- escaping is the first line
 * of defence against injection here, and the CSP is the second. Keep it that way: binding
 * handlers in the nonced script block is the house rule, not a style preference.
 */

/**
 * The Content-Security-Policy these pages are designed against.
 *
 * It lives here, next to the markup it constrains, so the policy and the pages cannot drift
 * apart -- and so a test can assert against the exact string the controller sends rather
 * than a copy of it. `default-src 'none'` denies by default; the absence of `unsafe-inline`
 * is what gives the nonce any meaning.
 */
export function cspHeader(nonce: string): string {
  return [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** Escape a value for interpolation into HTML text or a double-quoted attribute. */
export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
}

/** Embed a string safely inside an inline <script>, closing-tag breakout included. */
function jsString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** Embed a value as a JavaScript literal inside an inline <script>, under the same rule. */
function jsValue(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/</g, '\\u003c');
}

/** Human-readable descriptions for the scopes a citizen is asked to release. */
const SCOPE_LABELS: Record<string, string> = {
  profile: 'Your name, date of birth and gender',
  residency: 'Your residency status — state/area and assurance level',
  offline_access: 'Keep you signed in to this service',
  health: 'Access to Health services',
  tax: 'Access to Tax services',
  permits: 'Access to Permits services',
  subsidy: 'Access to Subsidy services',
};

/** Turn a raw scope string into the human-readable claims a citizen is consenting to. */
export function describeScopes(scope: string): string[] {
  const items = scope
    .split(/\s+/)
    .filter((s) => s && s !== 'openid')
    .map((s) => SCOPE_LABELS[s] ?? `Access to ${titleCase(s)} services`);
  // De-duplicate while preserving order.
  return [...new Set(items.length ? items : ['Your basic profile'])];
}

function titleCase(s: string): string {
  return s.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const STYLES = `
:root{
  --bg:#f4f6f8; --card:#ffffff; --fg:#1a1f24; --muted:#5b6670; --border:#dbe1e6;
  --primary:#0b6b3a; --primary-fg:#ffffff; --primary-weak:#e6f2ec;
  --danger:#9a1c1c; --danger-weak:#fbeaea; --ring:#0b6b3a55; --radius:14px;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#0f1417; --card:#171d22; --fg:#eef2f5; --muted:#9aa6b0; --border:#2a333a;
    --primary:#3fbf7f; --primary-fg:#05130c; --primary-weak:#12291d;
    --danger:#ff8f8f; --danger-weak:#2a1618; --ring:#3fbf7f55;
  }
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{
  margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
  background:var(--bg); color:var(--fg);
  font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;
  padding:20px;
}
.card{
  width:100%; max-width:440px; background:var(--card); border:1px solid var(--border);
  border-radius:var(--radius); box-shadow:0 1px 3px rgba(0,0,0,.06),0 8px 24px rgba(0,0,0,.06);
  padding:28px 24px; animation:rise .25s ease both;
}
@media (prefers-reduced-motion:reduce){.card{animation:none}}
@keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}
.brand svg{flex:none}
.brand-name{font-weight:650;font-size:15px;letter-spacing:.2px}
h1{font-size:20px;margin:0 0 6px}
.sub{color:var(--muted);margin:0 0 18px;font-size:14px}
.sub b{color:var(--fg)}
.alert{
  background:var(--danger-weak); color:var(--danger); border:1px solid transparent;
  border-radius:10px; padding:10px 12px; font-size:14px; margin:0 0 16px;
}
.tabs{display:flex;gap:6px;background:var(--bg);padding:4px;border-radius:10px;margin:0 0 16px}
.tab{
  flex:1; appearance:none; border:0; background:transparent; color:var(--muted);
  font:inherit; font-weight:600; font-size:14px; padding:9px 8px; border-radius:8px; cursor:pointer;
}
.tab[aria-selected="true"]{background:var(--card);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.tab:focus-visible{outline:2px solid var(--primary);outline-offset:1px}
.qr{
  display:grid;place-items:center; background:#fff; border:1px solid var(--border);
  border-radius:12px; padding:14px; margin:6px auto 10px; max-width:260px; aspect-ratio:1;
}
.qr svg{width:100%;height:auto;display:block}
.status{color:var(--muted);font-size:13px;text-align:center;margin:6px 0 0;min-height:1.2em}
.status.err{color:var(--danger)}
.spin{display:inline-block;width:14px;height:14px;border:2px solid var(--border);
  border-top-color:var(--primary);border-radius:50%;vertical-align:-2px;margin-right:6px;
  animation:sp .8s linear infinite}
@media (prefers-reduced-motion:reduce){.spin{animation:none}}
@keyframes sp{to{transform:rotate(360deg)}}
label{display:block;font-size:14px;font-weight:600;margin:0 0 6px}
input{
  width:100%; font:inherit; font-size:16px; padding:12px 12px; color:var(--fg);
  background:var(--card); border:1px solid var(--border); border-radius:10px;
}
select{
  width:100%; font:inherit; font-size:16px; padding:12px 12px; color:var(--fg);
  background:var(--card); border:1px solid var(--border); border-radius:10px;
}
input:focus,select:focus{outline:none;border-color:var(--primary);box-shadow:0 0 0 4px var(--ring)}
.field{margin:0 0 12px}
.notice{background:var(--bg);border:1px solid var(--border);border-radius:10px;padding:10px 12px;font-size:14px;margin:0 0 16px}
.notice p{margin:0 0 6px}
.notice p:last-child{margin:0}
.hint{color:var(--muted);font-size:13px;margin:6px 0 0}
.btn{
  appearance:none; width:100%; margin-top:14px; font:inherit; font-weight:650; font-size:16px;
  padding:13px 16px; border-radius:10px; border:1px solid transparent; cursor:pointer;
  background:var(--primary); color:var(--primary-fg);
}
.btn:disabled{opacity:.6;cursor:progress}
.btn:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
.btn.secondary{background:transparent;color:var(--fg);border-color:var(--border)}
.linkbtn{background:none;border:0;color:var(--primary);font:inherit;cursor:pointer;padding:6px 0;text-decoration:underline}
.claims{list-style:none;margin:8px 0 18px;padding:0;border:1px solid var(--border);border-radius:12px;overflow:hidden}
.claims li{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;font-size:14px}
.claims li+li{border-top:1px solid var(--border)}
.claims svg{flex:none;margin-top:2px;color:var(--primary)}
.privacy{display:flex;gap:8px;background:var(--primary-weak);border-radius:10px;padding:10px 12px;font-size:13px;color:var(--fg);margin:0 0 18px}
.privacy svg{flex:none;margin-top:1px;color:var(--primary)}
.actions{display:flex;gap:10px;align-items:center}
.actions .btn{margin-top:0;flex:1}
.deny{color:var(--muted);text-decoration:none;font-weight:600;font-size:14px;padding:12px}
.deny:hover{color:var(--fg)}
.foot{color:var(--muted);font-size:12px;text-align:center;margin:18px 0 0}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);border:0}
`;

const SHIELD = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2l7 3v6c0 4.5-3 8-7 11-4-3-7-6.5-7-11V5l7-3z" fill="var(--primary-weak)" stroke="var(--primary)" stroke-width="1.6"/><path d="M8.5 12l2.3 2.3L15.5 9.7" stroke="var(--primary)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHECK = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 6L9 17l-5-5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const LOCK = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2" stroke="currentColor" stroke-width="1.7"/><path d="M8 10V7a4 4 0 118 0v3" stroke="currentColor" stroke-width="1.7"/></svg>`;

function layout(title: string, brand: string, body: string, nonce: string): string {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<style nonce="${escapeHtml(nonce)}">${STYLES}</style></head>
<body><main class="card" role="main">
<div class="brand">${SHIELD}<span class="brand-name">${escapeHtml(brand)}</span></div>
${body}
</main></body></html>`;
}

/**
 * What the sign-in page needs in order to offer enrolment, for a service the jurisdiction
 * listed as an entry point (ADR-0019 s.8). All of it is the jurisdiction's configuration;
 * none of it came from the service or from the request.
 */
export interface EnrolEntryView {
  units: { code: string; name: string }[];
  /** The identifiers the applicant types, as the jurisdiction labels them. */
  inputs: { key: string; label: string; pattern?: string }[];
  /** The name of the input the one-time code is sent under. */
  proofInput: string;
  /** Whether the jurisdiction requires a face match on this channel. */
  faceMatch: boolean;
}

export interface LoginView {
  uid: string;
  brand: string;
  /** Friendly name of the requesting relying party, if known. */
  clientName?: string;
  error?: string;
  /** Per-response CSP nonce. Must match the `script-src`/`style-src` nonce on the header. */
  nonce: string;
  /** Present only for an entry point. Absent, the page has no enrolment in it at all. */
  enrol?: EnrolEntryView;
}

function enrolTab(v: EnrolEntryView | undefined): string {
  if (!v) return '';
  return `
  <button class="tab" id="tab-enrol" type="button" role="tab" aria-controls="pane-enrol" aria-selected="false" tabindex="-1">Not registered yet</button>`;
}

function enrolPane(v: EnrolEntryView | undefined): string {
  if (!v) return '';
  const units = v.units
    .map((u) => `<option value="${escapeHtml(u.code)}">${escapeHtml(u.name)}</option>`)
    .join('');
  const inputs = v.inputs
    .map(
      (i, n) => `
    <div class="field"><label for="enrol-in-${n}">${escapeHtml(i.label)}</label>
    <input id="enrol-in-${n}" data-key="${escapeHtml(i.key)}" autocomplete="off" spellcheck="false"${
      i.pattern ? ` pattern="${escapeHtml(i.pattern)}"` : ''
    } required></div>`,
    )
    .join('');
  const face = v.faceMatch
    ? `
    <div class="field"><label for="enrol-face">A photo of your face, taken now</label>
    <input id="enrol-face" type="file" accept="image/*" capture="user">
    <p class="hint">It is checked once against your identity record to confirm it is you, and it is not kept. If you cannot take one, you will be told where an officer can enrol you.</p></div>`
    : '';
  return `
<section id="pane-enrol" role="tabpanel" aria-labelledby="tab-enrol" hidden>
  <form id="enrol-start">
    <p class="sub">You can register as a resident now and carry on. A code will be sent to the phone registered with your identity record.</p>
    <div class="field"><label for="enrol-unit">Where you live</label>
    <select id="enrol-unit" required>${units}</select></div>${inputs}
    <div class="field"><label for="enrol-since">Living there since (optional)</label>
    <input id="enrol-since" type="date"></div>
    <button class="btn" type="submit" id="enrol-send">Send me a code</button>
    <p class="status" id="enrol-start-status" role="status" aria-live="polite"></p>
  </form>
  <form id="enrol-complete" hidden>
    <div class="field"><label for="enrol-code">Enter the code you were sent</label>
    <input id="enrol-code" inputmode="numeric" autocomplete="one-time-code" maxlength="16" required></div>${face}
    <button class="btn" type="submit" id="enrol-finish">Register and continue</button>
    <p class="status" id="enrol-status" role="status" aria-live="polite"></p>
  </form>
  <div class="notice" id="enrol-result" role="status" aria-live="polite" hidden></div>
</section>`;
}

/**
 * The script for the enrolment pane. Everything a response says is written with
 * `textContent`, never as markup: a refusal carries the jurisdiction's own free text.
 */
const ENROL_SCRIPT = `
// ---- enrolment, for a service the jurisdiction lets send people in -------
{
  let reference='',ids={};
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const say=(id,msg,err)=>{const el=$(id);el.textContent=msg;el.classList.toggle('err',!!err);};
  const restart=()=>{reference='';$('enrol-complete').hidden=true;$('enrol-start').hidden=false;$('enrol-code').value='';};
  function result(lines){
    const box=$('enrol-result');box.textContent='';
    for(const line of lines){if(!line)continue;const p=document.createElement('p');p.textContent=line;box.appendChild(p);}
    box.hidden=false;
  }
  // The capture is reduced before it is sent, so it fits in one request. Nothing about it is
  // judged here: no match and no liveness is decided on this device.
  async function faceSample(file){
    try{
      const bmp=await createImageBitmap(file);
      let side=480,q=0.7,out='';
      for(let i=0;i<4;i++){
        const k=Math.min(1,side/Math.max(bmp.width,bmp.height));
        const c=document.createElement('canvas');c.width=Math.max(1,Math.round(bmp.width*k));c.height=Math.max(1,Math.round(bmp.height*k));
        c.getContext('2d').drawImage(bmp,0,0,c.width,c.height);
        out=(c.toDataURL('image/jpeg',q).split(',')[1])||'';
        if(out.length<=88000)return out;
        side=Math.round(side*0.75);q-=0.1;
      }
      return '';
    }catch(e){return '';}
  }
  $('enrol-start').addEventListener('submit',async(e)=>{
    e.preventDefault();
    ids={};
    for(const el of $('enrol-start').querySelectorAll('input[data-key]'))ids[el.dataset.key]=el.value.trim();
    const btn=$('enrol-send');btn.disabled=true;$('enrol-result').hidden=true;say('enrol-start-status','');
    try{
      const r=await post('/enrol/start',{subnationalUnit:$('enrol-unit').value,identifiers:ids});
      if(r.status===429){say('enrol-start-status','Too many attempts. Please try again later.',true);}
      else if(r.status===400){say('enrol-start-status','Please check what you entered.',true);}
      else if(!r.ok){say('enrol-start-status','Registration is not available right now.',true);}
      else{
        reference=(await r.json()).reference;
        $('enrol-start').hidden=true;$('enrol-complete').hidden=false;
        setTimeout(()=>$('enrol-code').focus(),0);
      }
    }catch(err){say('enrol-start-status','Lost connection. Please try again.',true);}
    btn.disabled=false;
  });
  $('enrol-complete').addEventListener('submit',async(e)=>{
    e.preventDefault();
    const btn=$('enrol-finish');btn.disabled=true;say('enrol-status','Checking…');
    const body={reference,identifiers:Object.assign({},ids,{[enrol.proofInput]:$('enrol-code').value.trim()})};
    const since=$('enrol-since').value;if(since)body.residenceSince=since;
    const face=enrol.faceMatch?$('enrol-face').files[0]:null;
    if(face){const sample=await faceSample(face);if(sample)body.faceCapture=sample;}
    try{
      const r=await post('/enrol/complete',body);
      if(r.status===429){say('enrol-status','Too many attempts. Please try again later.',true);btn.disabled=false;return;}
      if(!r.ok){say('enrol-status','Registration is not available right now.',true);btn.disabled=false;return;}
      const o=await r.json();
      if(o.status==='signed_in'){say('enrol-status','You are registered. Signing you in…');window.location=o.returnTo;return;}
      say('enrol-status','');
      if(o.status==='refused'){
        result([
          o.reason==='SELF_SERVICE_FACE_MATCH_UNAVAILABLE'?'We could not confirm it is you from the photo, so you could not be registered here.':'You could not be registered here.',
          o.desk?'An officer can register you in person: '+o.desk:'',
          o.reference?'Your reference: '+o.reference:'',
          o.appealPath?'To contest this decision: '+o.appealPath:'',
          o.humanReview&&o.humanReview.path?'To ask for a person to review it: '+o.humanReview.path:'',
        ]);
      }else if(o.status==='pending'){
        result(['A check of your address has not finished. Please try again later.']);
      }else{
        result(['That could not be verified. Check the code and start again.']);
      }
      restart();
    }catch(err){say('enrol-status','Lost connection. Please try again.',true);}
    btn.disabled=false;
  });
}
`;

export function loginPage(v: LoginView): string {
  const uid = escapeHtml(v.uid);
  const requester = v.clientName
    ? `<p class="sub"><b>${escapeHtml(v.clientName)}</b> wants to verify your residency to sign you in.</p>`
    : '';
  const alert = v.error ? `<div class="alert" role="alert">${escapeHtml(v.error)}</div>` : '';

  const body = `
<h1>Sign in with your Residency</h1>
${requester}
${alert}
<div class="tabs" role="tablist" aria-label="Sign-in method">
  <button class="tab" id="tab-vp" type="button" role="tab" aria-controls="pane-vp" aria-selected="true">Scan with wallet</button>
  <button class="tab" id="tab-otp" type="button" role="tab" aria-controls="pane-otp" aria-selected="false" tabindex="-1">Use a one-time code</button>${enrolTab(v.enrol)}
</div>

<section id="pane-vp" role="tabpanel" aria-labelledby="tab-vp">
  <p class="sub">Scan this code with your wallet app to present your residency credential.</p>
  <div class="qr" id="qr" aria-label="Sign-in QR code"><span class="status"><span class="spin"></span>Loading…</span></div>
  <p class="status" id="vp-status" role="status" aria-live="polite"><span class="spin"></span>Waiting for your wallet…</p>
</section>

<section id="pane-otp" role="tabpanel" aria-labelledby="tab-otp" hidden>
  <form id="otp-start">
    <label for="rid">Residency ID</label>
    <input id="rid" name="residentId" autocomplete="off" autocapitalize="characters"
           spellcheck="false" placeholder="KT-XXXX-XXXX-X" aria-describedby="rid-hint">
    <p class="hint" id="rid-hint">We'll send a one-time code to the contact registered for this ID.</p>
    <button class="btn" type="submit" id="send-btn">Send me a code</button>
  </form>
  <form id="otp-verify" method="post" action="/interaction/${uid}/otp/verify" hidden>
    <input type="hidden" id="rid2" name="residentId">
    <label for="code">Enter the code we sent</label>
    <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code"
           pattern="[0-9]*" maxlength="8" placeholder="123456">
    <button class="btn" type="submit">Sign in</button>
    <button class="linkbtn" type="button" id="resend-btn">Send a new code</button>
    <p class="hint" id="resend-status" role="status" aria-live="polite"></p>
  </form>
</section>
${enrolPane(v.enrol)}

<p class="foot">Your national ID number is never shared with the service you are signing in to.</p>

<script nonce="${escapeHtml(v.nonce)}">
const uid=${jsString(v.uid)};
const base='/interaction/'+encodeURIComponent(uid);
const $=(id)=>document.getElementById(id);
${v.enrol ? `const enrol=${jsValue(v.enrol)};` : ''}

// ---- tabs ----------------------------------------------------------------
const tabs=${v.enrol ? "['vp','otp','enrol']" : "['vp','otp']"};
function show(which){
  for(const name of tabs){
    const on=name===which;
    $('tab-'+name).setAttribute('aria-selected',on);
    // Roving tabindex: only the selected tab is in the tab order, per the ARIA tabs pattern.
    $('tab-'+name).tabIndex=on?0:-1;
    $('pane-'+name).hidden=!on;
  }
  if(which==='vp')startVp();
  else if(which==='otp')setTimeout(()=>$('rid').focus(),0);
}
// Arrow keys move between tabs, which is the interaction a screen-reader user expects
// once role="tablist" is announced.
tabs.forEach((name,i)=>{
  $('tab-'+name).addEventListener('click',()=>show(name));
  $('tab-'+name).addEventListener('keydown',(e)=>{
    if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return;
    e.preventDefault();
    const next=tabs[(i+(e.key==='ArrowRight'?1:tabs.length-1))%tabs.length];
    show(next); $('tab-'+next).focus();
  });
});

// ---- primary factor: wallet presentation ---------------------------------
let polling=false,tries=0,netFails=0;
async function startVp(){
  if(polling)return; polling=true;
  const status=$('vp-status');
  try{
    const r=await fetch(base+'/vp/start');
    if(!r.ok)throw new Error('start failed');
    const {requestId,qrSvg}=await r.json();
    $('qr').innerHTML=qrSvg;
    const tick=async()=>{
      try{
        const res=await fetch(base+'/vp/poll?requestId='+encodeURIComponent(requestId));
        // A 4xx/5xx is the server telling us this poll will never succeed -- an expired or
        // unknown interaction, most often. Retrying it for the full five minutes strands
        // the citizen on a spinner, so only genuine network failures are retried, and only
        // a few times.
        if(!res.ok){
          if(res.status>=400&&res.status<500){fail('This sign-in has expired. Refresh to try again.');return;}
          throw new Error('poll '+res.status);
        }
        netFails=0;
        const p=await res.json();
        if(p.status==='authenticated'){status.textContent='Signing you in…';window.location=base+'/vp/complete?requestId='+encodeURIComponent(requestId);return;}
        if(p.status==='failed'){fail('That presentation was not accepted. Refresh to try again.');return;}
      }catch(e){
        if(++netFails>5){fail('Lost connection. Refresh to try again.');return;}
      }
      if(++tries<150)setTimeout(tick,2000); else fail('Timed out. Refresh to try again.');
    };
    setTimeout(tick,2000);
  }catch(e){
    fail('Could not start sign-in. Refresh to try again.');
  }
  function fail(msg){ status.classList.add('err'); status.textContent=msg; }
}

// ---- fallback factor: one-time code --------------------------------------
async function requestCode(rid){
  try{
    await fetch(base+'/otp/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({residentId:rid})});
  }catch(e){/* delivery outcome is intentionally opaque; never surface it */}
}
$('otp-start').addEventListener('submit',async(e)=>{
  e.preventDefault();
  const rid=$('rid').value.trim(); if(!rid)return;
  const btn=$('send-btn'); btn.disabled=true; btn.textContent='Sending…';
  await requestCode(rid);
  $('rid2').value=rid; $('otp-start').hidden=true; $('otp-verify').hidden=false;
  btn.disabled=false; btn.textContent='Send me a code';
  setTimeout(()=>$('code').focus(),0);
});
// Actually send a new code, rather than bouncing the citizen back to re-type an ID they
// have already given us.
$('resend-btn').addEventListener('click',async()=>{
  const rid=$('rid2').value; if(!rid)return;
  const btn=$('resend-btn'); btn.disabled=true;
  await requestCode(rid);
  btn.disabled=false;
  $('resend-status').textContent='If that ID is registered, a new code is on its way.';
  $('code').focus();
});
${v.enrol ? ENROL_SCRIPT : ''}
show('vp');
</script>`;
  return layout('Sign in', v.brand, body, v.nonce);
}

/**
 * What a resident is told when their residence level is below what the service requires
 * (ADR-0019 s.8): which access is withheld, why, and where the level is raised.
 */
export interface WithheldView {
  /** The service's sector scope, which is what is withheld. */
  sector: string;
  /** The level the jurisdiction says this service requires. */
  minimum: string;
  /** The level on the resident's record. */
  level: string;
  /** Where an enrolment officer will see them, when the jurisdiction has said. */
  desk?: string;
}

/** What each residence level means, in words a resident can act on. */
const RESIDENCE_LEVEL_WORDS: Record<string, string> = {
  RAL0: 'no evidence of residence',
  RAL1: 'residence stated on a record, not independently confirmed',
  RAL2: 'residence confirmed by an officer, an authority or a document',
  RAL3: 'residence confirmed at the highest level',
};

export interface ConsentView {
  uid: string;
  brand: string;
  clientName?: string;
  scope: string;
  /** Per-response CSP nonce. Must match the `style-src` nonce on the header. */
  nonce: string;
  /** Present only when this service's access is withheld from this resident. */
  withheld?: WithheldView;
}

export function consentPage(v: ConsentView): string {
  const uid = escapeHtml(v.uid);
  // No name means the client is registered with the OIDC provider but absent from country
  // config, so we have nothing vouched-for to show. Say that plainly rather than echoing a
  // raw client_id, which reads to a citizen as the name of the service asking.
  const who = escapeHtml(v.clientName ?? 'An unrecognised service');
  // A withheld scope is not listed among what will be shared, because it will not be.
  const shared = v.withheld
    ? v.scope
        .split(/\s+/)
        .filter((s) => s !== v.withheld!.sector)
        .join(' ')
    : v.scope;
  const claims = describeScopes(shared)
    .map((c) => `<li>${CHECK}<span>${escapeHtml(c)}</span></li>`)
    .join('');
  const words = (level: string) => escapeHtml(RESIDENCE_LEVEL_WORDS[level] ?? level);
  const withheld = v.withheld
    ? `<div class="notice" role="note">
<p><b>You will be signed in, but ${who} will not be given ${escapeHtml(describeScopes(v.withheld.sector)[0].replace(/^Access to /, 'access to '))}.</b></p>
<p>This service requires ${words(v.withheld.minimum)} (${escapeHtml(v.withheld.minimum)}). Your record shows ${words(v.withheld.level)} (${escapeHtml(v.withheld.level)}).</p>
<p>${
        v.withheld.desk
          ? `To raise it, an enrolment officer can record your evidence of residence: ${escapeHtml(v.withheld.desk)}`
          : 'To raise it, an enrolment officer can record your evidence of residence at an enrolment desk.'
      }</p>
</div>`
    : '';

  const body = `
<h1>Share your residency?</h1>
<p class="sub"><b>${who}</b> is asking to access:</p>
<ul class="claims">${claims}</ul>
${withheld}
<div class="privacy">${LOCK}<span>Your national ID number is never shared — only the residency details listed above, and only while you allow it.</span></div>
<form method="post" action="/interaction/${uid}/confirm" class="actions">
  <button class="btn" type="submit">Allow</button>
  <a class="deny" href="/interaction/${uid}/abort">Deny</a>
</form>`;
  return layout('Consent', v.brand, body, v.nonce);
}