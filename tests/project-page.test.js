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
};
const project = { name: 'Repair library', summary: unsafe };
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

test('a new project shows the account, exact fields and all native form decisions', () => {
  const html = render({ theory: null }, { handle: unsafe, pds: unsafe, expiresAt: unsafe, id: 'a/b"c' });
  assert.match(html, /Publish your ItFtI project/);
  assert.match(html, /<dt>Account<\/dt><dd>&lt;\/template&gt;.*\(did:plc:example\)/);
  assert.ok(html.indexOf('Link expires') < html.indexOf('The full project record'));
  assert.ok(html.includes(escapeHtml(JSON.stringify(project, null, 2))));
  assert.ok(!html.includes(unsafe));
  assert.ok(!html.includes('<script'));
  assert.match(html, /<form method="POST" action="\/confirm\/a%2Fb%22c">/);
  assert.match(html, /name="decision" value="confirm">Publish project/);
  assert.match(html, /name="decision" value="cancel"/);
  assert.match(html, /<textarea id="project-note" name="note" rows="3" maxlength="1000"/);
  assert.match(html, /name="decision" value="changes_requested"/);
});

test('an edit shows escaped before and after values and the complete proposed record', () => {
  const diff = [{ field: unsafe, before: 'An earlier value', after: unsafe }];
  const html = render({ current: { name: 'Before' }, diff, theory: null }, { currentCid: 'cid-1' });
  assert.match(html, /Publish changes to your ItFtI project/);
  assert.match(html, /<dt>Current version<\/dt><dd>cid-1<\/dd>/);
  assert.ok(html.includes(`<h3>${escapeHtml(unsafe)}</h3><p>Before</p><pre>&quot;An earlier value&quot;</pre>`));
  assert.ok(html.includes(`<p>After</p><pre>&quot;${escapeHtml(unsafe)}&quot;</pre>`));
  assert.ok(html.includes(escapeHtml(JSON.stringify(project, null, 2))));
  assert.ok(!html.includes(unsafe));
});

test('theory text and uncertainty come before a local, accessible diagram', () => {
  const html = render();
  const line = `${escapeHtml(theory.nodes[0].label)} → Keep tools in use. Partly supported. How: People learn how to make common repairs.`;
  assert.ok(html.includes(escapeHtml(theory.title)));
  assert.ok(html.includes(escapeHtml(theory.uncertainty)));
  assert.match(html, /Support labels are judgements with reasons, not measurements/);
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

test('removal identifies only the records being deleted and leaves other readings untouched', () => {
  const theories = [{
    key: 'theory-key', uri: 'at://did:plc:example/org.itfti.theoryOfChange/theory-key',
    cid: 'theory-cid', record: theory,
  }];
  const removal = render({ current: project, theory: null, theories }, { action: 'project_unpublish', currentCid: 'project-cid' });
  assert.match(removal, /Project record to remove/);
  assert.ok(removal.includes(candidate.projectUri));
  assert.ok(removal.includes(theories[0].uri));
  assert.ok(removal.includes(escapeHtml(JSON.stringify(project, null, 2))));
  assert.ok(removal.includes(escapeHtml(JSON.stringify(theory, null, 2))));
  assert.match(removal, /Readings in other people’s accounts will stay untouched/);
  assert.doesNotMatch(removal, /theory-diagram-source/);
  assert.ok(!removal.includes(unsafe));

  const standalone = render({ project: null, theory: null, theories }, { action: 'theory_unpublish', currentCid: 'theory-cid' });
  assert.match(standalone, /This does not remove the project record/);
  assert.match(standalone, /name="decision" value="confirm">Remove theory of change/);
  assert.ok(standalone.includes(theories[0].uri));
  assert.doesNotMatch(standalone, /Project record to remove/);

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
