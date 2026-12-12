import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { escapeHtml } from '../src/html.js';
import { CONFIRM_CSP } from '../src/confirm/page.js';
import { createProjectAssetRoutes, projectConfirmPage, projectMessagePage, PROJECT_CONFIRM_CSP } from '../src/confirm/project-page.js';
import { listen } from './helpers.js';

const unsafe = '</template><img src=x onerror=alert(1)>';
const options = {
  id: 'pending-id',
  action: 'project_publish',
  handle: 'example.test',
  did: 'did:plc:example',
  pds: 'https://pds.example.test',
  currentCid: null,
  expiresAt: '2026-12-04T13:20:00.000Z',
  now: Date.parse('2026-12-04T13:10:00.000Z'),
};
const project = {
  name: 'Repair library', summary: unsafe, areas: ['repair', 'access to services'], status: 'active',
  links: [{ label: 'Repair guide', url: 'https://repair.example.test/guide' }],
  reports: [{ id: 'repair-report', title: 'Repair learning report', url: 'https://repair.example.test/report', revision: '2', provenance: 'ai-assisted', state: 'current', period: 'January to June' }],
  supportProfile: 'https://repair.example.test/support',
};
const theory = {
  title: `Repair more things ${unsafe}`,
  uncertainty: `Will people return?\n${unsafe}`,
  nodes: [
    { id: 'a', kind: 'activity', label: `Run repair sessions ${unsafe}` },
    { id: 'b', kind: 'outcome', label: 'Keep tools in use' },
  ],
  links: [{ from: 'a', to: 'b', support: 'partly-supported', mechanism: 'People learn how to make common repairs' }],
};
const candidate = {
  projectKey: 'project-key',
  projectUri: 'at://did:plc:example/org.itfti.project/project-key',
  project,
  current: null,
  theory,
  theoryKey: 'theory-key',
  theories: [],
  diff: [],
};

const render = (changes = {}, overrides = {}) => projectConfirmPage({
  ...options,
  ...overrides,
  candidate: { ...candidate, ...changes },
});

const beforeAudit = (html) => html.slice(0, html.indexOf('<details class="exact-record">'));
const audit = (html) => html.slice(html.indexOf('<details class="exact-record">'));

test('a new project leads with a readable preview and keeps the complete audit below all decisions', () => {
  const html = render({ theory: null }, { handle: unsafe, pds: unsafe, expiresAt: unsafe, id: 'a/b"c' });
  const visible = beforeAudit(html);
  assert.match(html, /Publish your ItFtI project/);
  // A handle that isn't one is never shown, and the DID never stands in for it.
  assert.match(visible, /Account: <strong>Unnamed account<\/strong>/);
  assert.ok(!visible.includes(unsafe));
  assert.ok(!visible.includes('did:plc:example'));
  assert.match(visible, /<h2 class="project-name">Repair library<\/h2>/);
  assert.ok(visible.includes(`<p class="project-summary multiline">${escapeHtml(unsafe)}</p>`));
  assert.match(visible, /<h3>Areas of impact<\/h3>/);
  assert.match(visible, /<li>repair<\/li>/);
  assert.match(visible, /<strong>Status:<\/strong> active/);
  assert.match(visible, /href="https:\/\/repair.example.test\/guide"/);
  assert.match(visible, /Reports &amp; learning/);
  assert.match(visible, /AI-assisted · current · revision 2/);
  assert.match(visible, /How to support this project/);
  assert.doesNotMatch(visible, /<pre>|Project key|Theory key|Project record URI|Current CID/);
  assert.match(html, /<details class="exact-record"><summary>Exact record<\/summary>/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.ok(html.indexOf('</form>') < html.indexOf('<details class="exact-record">'));
  assert.ok(audit(html).includes(escapeHtml(JSON.stringify({
    action: options.action, currentCid: null, expiresAt: unsafe, candidate: { ...candidate, theory: null },
  }, null, 2))));
  assert.ok(!html.includes(unsafe));
  assert.ok(!html.includes('<script'));
  assert.match(html, /<form method="POST" action="\/confirm\/a%2Fb%22c">/);
  assert.match(html, /name="decision" value="confirm">Publish project/);
  assert.match(html, /name="decision" value="cancel"/);
  assert.match(html, /<textarea id="project-note" name="note" rows="3" maxlength="1000"/);
  assert.match(html, /name="decision" value="changes_requested"/);
});

test('expiry is UTC and relative, unknown servers are omitted, and technical fields stay in the audit', () => {
  const html = render({}, { pds: null, currentCid: 'current-cid' });
  const visible = beforeAudit(html);
  assert.match(visible, /This link expires at 13:20 UTC \(in 10 minutes\)\./);
  assert.doesNotMatch(visible, /2026-12-04T13:20|Account server|current-cid|project-key|theory-key|at:\/\//);
  assert.match(audit(html), /Current CID/);
  assert.match(audit(html), /current-cid/);
  assert.match(audit(html), /project-key/);
  assert.match(audit(html), /theory-key/);
  assert.match(audit(html), /2026-12-04T13:20:00.000Z/);
  assert.match(beforeAudit(render({}, { now: Date.parse('2026-12-04T13:19:30Z') })), /in 1 minute\)/);
});

test('the unclaimed preview shows the public notice before details and escapes the holder and project names', () => {
  const unclaimed = { ...project, name: `Repair library ${unsafe}`, unclaimed: true };
  const html = render({ project: unclaimed }, { displayName: `Outside group ${unsafe}` });
  const visible = beforeAudit(html);
  const attribution = `<strong>${escapeHtml(`Outside group ${unsafe}`)}</strong> made this page. ${escapeHtml(`${unclaimed.name} hasn't claimed it and didn't write the theory of change below.`)}`;
  assert.match(visible, /<h1>Publish an unclaimed project page<\/h1>/);
  assert.ok(visible.includes(attribution));
  assert.ok(visible.includes(escapeHtml(`Theory of change, reconstructed by Outside group ${unsafe}`)));
  assert.ok(visible.indexOf(attribution) < visible.indexOf('class="project-summary multiline"'));
  assert.match(visible, /email <a href="mailto:hello@citizeninfra\.org">hello@citizeninfra\.org<\/a>\./);
  assert.doesNotMatch(visible, /bsky\.app/);
  assert.ok(!html.includes(unsafe));

  const empty = render({ project: unclaimed, theory: null }, { handle: 'handle.invalid' });
  assert.match(empty, /hasn&#39;t claimed it\./);
  assert.doesNotMatch(empty, /didn&#39;t write the theory of change below/);
  assert.doesNotMatch(render(), /aria-label="Unclaimed project"|Theory of change, reconstructed by/);
});

test('an edit shows plain Before and After values with exact JSON only in the collapsed audit', () => {
  const diff = [{ field: unsafe, before: 'An earlier value', after: unsafe }];
  const html = render({ current: { name: 'Before' }, diff, theory: null }, { currentCid: 'cid-1' });
  assert.match(html, /Publish changes to your ItFtI project/);
  const visible = beforeAudit(html);
  assert.match(visible, /What changes/);
  assert.ok(visible.includes(`<h3>${escapeHtml(unsafe)}</h3>`));
  assert.ok(visible.includes('<h4>Before</h4><p class="multiline">An earlier value</p>'));
  assert.ok(visible.includes(`<h4>After</h4><p class="multiline">${escapeHtml(unsafe)}</p>`));
  assert.doesNotMatch(visible, /<pre>|&quot;An earlier value&quot;|cid-1/);
  assert.ok(audit(html).includes(escapeHtml(JSON.stringify({
    action: options.action, currentCid: 'cid-1', expiresAt: options.expiresAt,
    candidate: { ...candidate, current: { name: 'Before' }, diff, theory: null },
  }, null, 2))));
  assert.ok(!html.includes(unsafe));
});

test('plain change lists and links are readable and unsafe URLs cannot become active', () => {
  const html = render({
    current: project, theory: null,
    project: { ...project, links: [{ label: unsafe, url: 'javascript:alert(1)' }] },
    diff: [
      { field: 'areas', before: ['old area'], after: ['new area'] },
      { field: 'supportProfile', before: null, after: 'https://repair.example.test/support' },
    ],
  });
  const visible = beforeAudit(html);
  assert.match(visible, /<li>old area<\/li>/);
  assert.match(visible, /<li>new area<\/li>/);
  assert.match(visible, /<h3>How to support this project<\/h3>/);
  assert.match(visible, /Not set\./);
  assert.ok(!visible.includes('href="javascript:'));
  assert.ok(visible.includes(escapeHtml(unsafe)));
});

test('theory text and uncertainty come before a local, accessible diagram', () => {
  const html = render();
  const line = `${escapeHtml(theory.nodes[0].label)} → Keep tools in use. Partly supported. How: People learn how to make common repairs.`;
  assert.ok(html.includes(escapeHtml(theory.title)));
  assert.ok(html.includes(escapeHtml(theory.uncertainty)));
  assert.match(html, /Support labels are the author’s judgement, with reasons\. They are not measurements/);
  assert.match(html, /<strong>How it was made:<\/strong> Not stated\./);
  assert.match(render({ theory: { ...theory, method: 'Read the fictional website.' } }), /<strong>How it was made:<\/strong> Read the fictional website\./);
  assert.ok(html.indexOf(line) > -1 && html.indexOf(line) < html.indexOf('theory-diagram-box'));
  assert.match(html, /role="region" aria-labelledby="theory-diagram-title" aria-describedby="theory-diagram-description" tabindex="0" hidden/);
  assert.match(html, /<template id="theory-diagram-source">flowchart LR\n/);
  assert.ok(html.includes('#60;/template#62;'));
  assert.ok(!html.includes(unsafe));
  assert.deepEqual(html.match(/<script[^>]*>/g), ['<script type="module" src="/assets/itfti-project-confirm/diagram.js">']);

  const retry = render({ project: null, current: project }, { action: 'theory_retry', currentCid: 'cid-1' });
  assert.match(retry, /name="decision" value="confirm">Publish theory of change/);
  assert.match(retry, /The project record will stay as it is/);
  assert.doesNotMatch(retry, /The full project record that will be published/);
});

test('URL-only and report metadata edits show each changed value as plain text', () => {
  const before = {
    links: [{ label: 'Guide', url: 'https://repair.example.test/guide-v1' }],
    reports: [{ ...project.reports[0], published: '2026-01-01', statusUrl: 'https://repair.example.test/status-v1' }],
  };
  const after = {
    links: [{ label: 'Guide', url: 'https://repair.example.test/guide-v2' }],
    reports: [{ ...before.reports[0], id: 'new-report-id', published: '2026-02-01', statusUrl: 'https://repair.example.test/status-v2' }],
  };
  const html = render({
    current: { ...project, ...before }, project: { ...project, ...after }, theory: null,
    diff: Object.keys(before).map((field) => ({ field, before: before[field], after: after[field] })),
  });
  const changes = beforeAudit(html).split('<section aria-label="Project changes">')[1];
  for (const value of [
    'https://repair.example.test/guide-v1', 'https://repair.example.test/guide-v2',
    'repair-report', 'new-report-id', '2026-01-01', '2026-02-01',
    'https://repair.example.test/status-v1', 'https://repair.example.test/status-v2',
  ]) assert.ok(changes.includes(`<p class="multiline">${value}</p>`), value);
  assert.match(changes, /<dt>Report ID<\/dt>/);
  assert.match(changes, /<dt>Published<\/dt>/);
  assert.doesNotMatch(changes, /<pre>|<a /);
});

test('removal identifies only the records being deleted and leaves other readings untouched', () => {
  const theories = [{
    key: 'theory-key', uri: 'at://did:plc:example/org.itfti.theoryOfChange/theory-key',
    cid: 'theory-cid', record: theory,
  }];
  const removal = render({ current: project, theory: null, theories }, { action: 'project_unpublish', currentCid: 'project-cid' });
  assert.match(removal, /Project to remove/);
  assert.match(beforeAudit(removal), /Repair library/);
  assert.ok(audit(removal).includes(candidate.projectUri));
  assert.ok(audit(removal).includes(theories[0].uri));
  assert.ok(audit(removal).includes(escapeHtml(JSON.stringify({
    action: 'project_unpublish', currentCid: 'project-cid', expiresAt: options.expiresAt,
    candidate: { ...candidate, current: project, theory: null, theories },
  }, null, 2))));
  assert.doesNotMatch(beforeAudit(removal), /<pre>|project-cid|theory-cid|at:\/\//);
  assert.match(removal, /Readings in other people’s accounts will stay untouched/);
  assert.doesNotMatch(removal, /theory-diagram-source/);
  assert.ok(!removal.includes(unsafe));

  const standalone = render({ project: null, theory: null, theories }, { action: 'theory_unpublish', currentCid: 'theory-cid' });
  assert.match(standalone, /This does not remove the project record/);
  assert.match(standalone, /name="decision" value="confirm">Remove theory of change/);
  assert.ok(standalone.includes(theories[0].uri));
  assert.doesNotMatch(standalone, /Project to remove/);

  const projectOnly = render({ current: project, theory: null }, { action: 'project_unpublish' });
  assert.match(projectOnly, /No theory of change records will be removed/);
});

test('message pages escape notes, messages, headings and link attributes', () => {
  const publicUrl = 'https://app.itfti.org/project/did%3Aplc%3Aexample/key?x=1&y=2';
  const html = projectMessagePage({ title: unsafe, message: unsafe, note: unsafe, publicUrl, retryUrl: 'https://mcp.example.test/confirm/retry' });
  assert.equal(html.split(escapeHtml(unsafe)).length - 1, 4);
  assert.ok(!html.includes(unsafe));
  assert.ok(html.includes(`href="${escapeHtml(publicUrl)}"`));
  assert.match(html, /href="\/confirm\/retry">Review and retry the theory of change/);
  const signIn = projectMessagePage({ title: 'Sign in again', message: 'Sign in to continue.', retryUrl: '/auth/login?return=/confirm/retry' });
  assert.match(signIn, /href="\/auth\/login\?return=\/confirm\/retry">Sign in again/);
  for (const url of ['javascript:alert(1)', '//other.example.test/', '/\\other.example.test/']) {
    const refused = projectMessagePage({ title: 'Refused', message: 'Refused', publicUrl: url, retryUrl: url });
    assert.doesNotMatch(refused, /View your published project|Review and retry/);
  }
});

test('the project CSP permits only its self-hosted script and inline styling', () => {
  const directives = Object.fromEntries(PROJECT_CONFIRM_CSP.split('; ').map((directive) => {
    const [name, ...parts] = directive.split(' ');
    return [name, parts];
  }));
  assert.deepEqual(directives, {
    'default-src': ["'none'"],
    'script-src': ["'self'"],
    'style-src': ["'self'", "'unsafe-inline'"],
    'connect-src': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
    'base-uri': ["'none'"],
  });
  assert.doesNotMatch(CONFIRM_CSP, /script-src/);
});

test('the asset router serves a small browser entry and local generated chunks', async () => {
  const app = express();
  app.use(createProjectAssetRoutes());
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const assets = `${base}/assets/itfti-project-confirm`;
  try {
    const entry = await fetch(`${assets}/diagram.js`);
    assert.equal(entry.status, 200);
    assert.match(entry.headers.get('content-type'), /javascript/);
    assert.doesNotMatch(entry.headers.get('cache-control'), /immutable/);
    const source = await entry.text();
    assert.ok(source.length < 5_000, 'Mermaid must load separately from the browser entry');
    assert.ok(source.includes('diagram-measurement'));
    const measurementStyle = /\.style\.cssText="([^"]+)"/.exec(source)?.[1];
    assert.match(measurementStyle, /position:\s*fixed/);
    assert.match(measurementStyle, /visibility:\s*hidden/);
    assert.doesNotMatch(measurementStyle, /display:\s*none/);
    const mermaid = /import\("\.\/(chunks\/[A-Za-z0-9_.-]+\.js)"\)/.exec(source)?.[1];
    assert.ok(mermaid, 'the Mermaid dynamic import must point at a local chunk');
    const bundle = await fetch(`${assets}/${mermaid}`);
    assert.equal(bundle.status, 200);
    assert.match(bundle.headers.get('content-type'), /javascript/);
    assert.ok((await bundle.text()).length > source.length);
    for (const path of ['', '/chunks/', '/%2e%2e%2fpackage.json', '/missing.js']) {
      const response = await fetch(`${assets}${path}`, { redirect: 'manual' });
      assert.equal(response.status, 404);
      await response.text();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
