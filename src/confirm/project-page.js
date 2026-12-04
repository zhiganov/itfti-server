import express, { Router } from 'express';
import { escapeHtml, SOURCE_FOOTER } from '../html.js';
import { tocToMermaid, tocToText } from '../rules/toc-mermaid.mjs';
import { PROJECT_ASSET_ROOT, PROJECT_ASSET_URL } from './assets/paths.js';

export const PROJECT_CONFIRM_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export function createProjectAssetRoutes() {
  const router = Router();
  router.use(PROJECT_ASSET_URL, express.static(PROJECT_ASSET_ROOT, { index: false, redirect: false }));
  return router;
}

const actions = {
  project_publish: ['Publish your ItFtI project', 'Publish project'],
  project_unpublish: ['Remove your published ItFtI project', 'Remove project'],
  theory_unpublish: ['Remove your theory of change', 'Remove theory of change'],
  theory_retry: ['Publish your theory of change', 'Publish theory of change'],
};

const record = (value) => `<pre>${escapeHtml(JSON.stringify(value, null, 2) ?? 'Not set')}</pre>`;
const details = (rows) => `<dl>${rows.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>`;

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui;max-width:720px;margin:40px auto;padding:20px;color:#1c1917}
h1{font-size:1.5rem;margin-top:0}h2{font-size:1.17rem;margin-top:1.75rem}h3{font-size:1rem}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px}
dt,label{font-weight:600}dd{margin:0}
p,dd,li,summary,h1,h2,h3{overflow-wrap:anywhere}
li+li{margin-top:.5rem}
pre{background:#f5f5f4;padding:12px;border-radius:4px;white-space:pre-wrap;overflow-wrap:anywhere}
.multiline{white-space:pre-wrap}
.diagram-box{max-height:32rem;overflow:auto;border:1px solid #d6d3d1;border-radius:4px;padding:12px}
.diagram-box svg{display:block;max-width:none}
form{margin-top:1.75rem;padding-top:1rem;border-top:1px solid #d6d3d1}
label{display:block;margin:1rem 0 .4rem}
textarea{display:block;box-sizing:border-box;width:100%;max-width:100%;resize:vertical;padding:8px;border:1px solid #78716c;border-radius:4px;font:inherit;color:inherit}
button{background:#1c1917;color:white;border:1px solid #1c1917;padding:10px 20px;border-radius:4px;cursor:pointer;margin:4px 8px 4px 0;font:inherit}
button.secondary{background:white;color:#1c1917;border-color:#78716c}
button:hover{background:#44403c}button.secondary:hover{background:#f5f5f4}
:focus-visible{outline:2px solid #292524;outline-offset:3px}
@media(max-width:480px){body{margin:20px auto}dl{grid-template-columns:minmax(0,1fr)}dd{margin-bottom:.5rem}}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
${SOURCE_FOOTER}
</body>
</html>`;
}

function theoryPreview(theory) {
  const lines = tocToText(theory);
  const linkList = lines
    ? `<ul>${lines.split('\n').map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
    : '<p>No links between steps were provided.</p>';
  const uncertainty = escapeHtml(theory.uncertainty || 'None stated.');
  return `<h2>Theory of change</h2>
<h3>${escapeHtml(theory.title)}</h3>
${linkList}
<p class="multiline"><strong>Uncertainty:</strong> ${uncertainty}</p>
<p>Support labels are judgements with reasons, not measurements.</p>
${theoryDiagram(theory)}`;
}

function theoryDiagram(theory) {
  let source;
  try {
    // The app puts its text list below the diagram; this page puts it first.
    source = tocToMermaid(theory).replace(/^  accDescr:.*$/m, '  accDescr: A theory of change. The text above the diagram describes the links.');
  } catch {
    return '<p>The diagram could not be drawn. You can review the theory in the text above.</p>';
  }
  return `<h3 id="theory-diagram-title">Theory of change diagram</h3>
<p id="theory-diagram-description">The list above describes the links. Scroll inside the diagram to see more if it does not fit.</p>
<p id="theory-diagram-status" role="status">If the diagram does not load, you can review the theory in the text above.</p>
<div id="theory-diagram-box" class="diagram-box" role="region" aria-labelledby="theory-diagram-title" aria-describedby="theory-diagram-description" tabindex="0" hidden></div>
<template id="theory-diagram-source">${escapeHtml(source)}</template>
<script type="module" src="${PROJECT_ASSET_URL}/diagram.js"></script>`;
}

function publicationPreview(candidate) {
  const { projectKey, projectUri, project, current, theory, theoryKey, diff } = candidate;
  const target = details([
    ['Project key', projectKey],
    ['Project record URI', projectUri],
    ...(theory ? [['Theory key', theoryKey]] : []),
  ]);
  let projectPreview = '<p>This adds a new theory of change to the project. The project record will stay as it is.</p>';
  if (project) {
    const changes = diff.map(({ field, before, after }) =>
      `<h3>${escapeHtml(field)}</h3><p>Before</p>${record(before)}<p>After</p>${record(after)}`).join('\n');
    const diffPreview = current ? `<h2>What changes</h2>\n${changes || '<p>No project field changes.</p>'}` : '';
    projectPreview = `${diffPreview}\n<h2>The full project record that will be published</h2>\n${record(project)}`;
  }
  return `${target}\n${projectPreview}\n${theory ? theoryPreview(theory) : ''}`;
}

function theoryRemoval({ key, uri, cid, record: value }) {
  return `<h3>${escapeHtml(value.title || 'Theory of change')}</h3>
${details([['Theory key', key], ['Theory record URI', uri], ['Version', cid]])}
${record(value)}`;
}

function removalPreview(action, candidate, currentCid) {
  const { projectKey, projectUri, current, theories } = candidate;
  const deletingProject = action === 'project_unpublish';
  const project = deletingProject
    ? `<h2>Project record to remove</h2>${details([['Project key', projectKey], ['Project record URI', projectUri], ['Version', currentCid]])}${record(current)}`
    : '<p>This does not remove the project record.</p>';
  const theoryRecords = theories.length
    ? `<h2>Records to remove: theories of change</h2>${theories.map(theoryRemoval).join('\n')}`
    : '<p>No theory of change records will be removed.</p>';
  return `${project}\n${theoryRecords}\n<p>Readings in other people’s accounts will stay untouched.</p>`;
}

export function projectConfirmPage({ id, action, handle, did, pds, currentCid, candidate, expiresAt }) {
  let [title, approve] = actions[action];
  if (action === 'project_publish') {
    if (!candidate.project) [title, approve] = actions.theory_retry;
    else if (candidate.current) [title, approve] = ['Publish changes to your ItFtI project', 'Publish changes'];
  }
  const account = details([
    ['Account', handle && handle !== did ? `${handle} (${did})` : did],
    ['Link expires', expiresAt],
    ['Account server', pds || 'Unknown'],
    ['Current version', currentCid || 'None yet'],
  ]);
  const preview = action === 'project_unpublish' || action === 'theory_unpublish'
    ? removalPreview(action, candidate, currentCid)
    : publicationPreview(candidate);
  return shell(title, `${account}
${preview}
<form method="POST" action="/confirm/${escapeHtml(encodeURIComponent(id))}">
  <button type="submit" name="decision" value="confirm">${escapeHtml(approve)}</button>
  <button type="submit" name="decision" value="cancel" class="secondary">Cancel</button>
  <label for="project-note">Note to your agent</label>
  <p id="project-note-help">To ask for changes, say what you want your agent to revise.</p>
  <textarea id="project-note" name="note" rows="3" maxlength="1000" aria-describedby="project-note-help"></textarea>
  <button type="submit" name="decision" value="changes_requested" class="secondary">Ask for changes</button>
</form>`);
}

function localRetryPath(url) {
  if (typeof url !== 'string') return null;
  if (/^\/(?![\\/])[^\s\\]*$/.test(url)) return url;
  // The tool returns an absolute retry URL. In the browser, use its local confirmation path.
  return /^https?:\/\/[^/?#]+(\/confirm\/[A-Za-z0-9_-]+)$/.exec(url)?.[1] ?? null;
}

export function projectMessagePage({ title, message, publicUrl, retryUrl, note }) {
  const publicLink = typeof publicUrl === 'string' && publicUrl.startsWith('https://app.itfti.org/project/')
    ? `<p><a href="${escapeHtml(publicUrl)}">View your published project</a></p>` : '';
  const retryPath = localRetryPath(retryUrl);
  const retryLabel = retryPath?.startsWith('/auth/login?') ? 'Sign in again' : 'Review and retry the theory of change';
  const retryLink = retryPath ? `<p><a href="${escapeHtml(retryPath)}">${escapeHtml(retryLabel)}</a></p>` : '';
  const feedback = note ? `<h2>Note to your agent</h2><p class="multiline">${escapeHtml(note)}</p>` : '';
  return shell(title, `<p>${escapeHtml(message)}</p>\n${feedback}\n${publicLink}\n${retryLink}`);
}
