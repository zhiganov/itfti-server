const nodeIdPattern = /^[a-z0-9-]{1,32}$/;
const nodeKinds = new Set(['activity', 'output', 'outcome', 'impact', 'condition']);
// Visible words for each support value. The record values stay as they are.
const supportStyles = new Map([
  ['supported', { arrow: '==>', label: 'supported' }],
  ['partly-supported', { arrow: '-->', label: 'partly supported' }],
  ['insufficient', { arrow: '-.->', label: 'not enough evidence' }],
  ['conflicting', { arrow: '-.->', label: 'evidence conflicts' }],
]);
const notAssessed = { arrow: '-.->', label: 'not checked yet' };

// Diagram labels stay short; the full label is shown on demand. A first clause
// is kept whole up to this length, so it isn't cut mid-phrase.
const SHORT_MAX = 60;

const classes = [
  'classDef activity fill:#fff,stroke:#8a0000',
  'classDef output fill:#fff,stroke:#8a0000',
  'classDef outcome fill:#fbeaea,stroke:#8a0000',
  'classDef impact fill:#f3d0d0,stroke:#8a0000,stroke-width:3px',
  'classDef condition fill:#fff,stroke:#8a0000,stroke-dasharray:4 3',
];

function indexNodes({ nodes, links }) {
  const indexes = new Map();
  for (const [index, { id }] of nodes.entries()) {
    if (typeof id !== 'string' || !nodeIdPattern.test(id)) {
      throw new Error(`Invalid node id ${JSON.stringify(id)}: expected 1 to 32 lowercase letters, digits or hyphens`);
    }
    if (indexes.has(id)) throw new Error(`Duplicate node id: ${id}`);
    indexes.set(id, index);
  }
  for (const { from, to } of links) {
    if (!indexes.has(from)) throw new Error(`Link from ${from} to ${to}: missing node ${from}`);
    if (!indexes.has(to)) throw new Error(`Link from ${from} to ${to}: missing node ${to}`);
    if (from === to) throw new Error(`Self-link at node: ${from}`);
  }
  return indexes;
}

function describeLink({ support, relation }) {
  const { arrow, label } = supportStyles.get(support) ?? notAssessed;
  return { arrow, label: relation === 'condition' ? `condition, ${label}` : label };
}

function singleLine(text) {
  return text.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, ' ');
}

function escapeMermaid(text) {
  // Encode source delimiters, including percent signs used for Mermaid directives.
  return singleLine(text).replace(/[&"<>#%;`\\]/g, (char) => `#${char.charCodeAt(0)};`);
}

// A node's diagram label: its shortLabel, or the first clause of its label,
// cut at a word if it is longer than 60 characters.
export function shortNodeLabel(node) {
  const own = plainText(node.shortLabel ?? '');
  if (own) return own;
  const full = plainText(node.label);
  const clause = full.split(/[,;:(]|\s[-–—]\s/)[0].trim() || full;
  if ([...clause].length <= SHORT_MAX) return clause;
  // Prefer ending at a whole phrase: before a joining word, if enough is left.
  const joins = [...clause.matchAll(/ (?:and|while|through|with|by|for|so|to|in|at) /g)]
    .map(({ index }) => index).filter((index) => index >= 15 && index <= SHORT_MAX);
  if (joins.length) return clause.slice(0, joins.at(-1));
  let cut = '';
  for (const word of clause.split(' ')) {
    const next = cut ? `${cut} ${word}` : word;
    if ([...next].length > SHORT_MAX - 1) break;
    cut = next;
  }
  return `${cut || [...clause].slice(0, SHORT_MAX - 1).join('')}…`;
}

// The record has already passed lexicon validation. Check its graph here.
// Line style carries support, so only assessed links and conditions get words.
// Impact nodes get their own shape, so the end point reads without colour.
export function tocToMermaid(record, { direction = 'LR' } = {}) {
  if (direction !== 'LR' && direction !== 'TD') {
    throw new Error('Invalid Mermaid direction: expected LR or TD');
  }
  const indexes = indexNodes(record);
  const nodes = record.nodes.map((node, index) => {
    const nodeClass = nodeKinds.has(node.kind) ? node.kind : 'activity';
    const text = `"${escapeMermaid(shortNodeLabel(node))}"`;
    return `n${index}${nodeClass === 'impact' ? `[[${text}]]` : `[${text}]`}:::${nodeClass}`;
  });
  const links = record.links.map((link) => {
    const { arrow, label } = describeLink(link);
    const words = supportStyles.has(link.support) ? label : link.relation === 'condition' ? 'condition' : '';
    return `n${indexes.get(link.from)} ${arrow}${words ? `|"${words}"|` : ''} n${indexes.get(link.to)}`;
  });
  const lines = [
    `accTitle: ${escapeMermaid(record.title)}`,
    'accDescr: A theory of change. The list below the diagram gives every link in words.',
    ...nodes,
    ...links,
    ...classes,
  ];
  return `flowchart ${direction}\n${lines.map((line) => `  ${line}\n`).join('')}`;
}

function plainText(text) {
  return singleLine(text).trim();
}

function sentence(text) {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

// Every link as data, for pages that show the short line first and the
// details on demand: full and short labels for both ends.
export function tocLinks(record) {
  const indexes = indexNodes(record);
  // Each node's note goes with the first link that mentions the node.
  const noted = new Set();
  const notesFor = (id, node) => {
    if (noted.has(id)) return [];
    noted.add(id);
    const note = plainText(node.note ?? '');
    return note ? [{ label: shortNodeLabel(node), note }] : [];
  };
  return record.links.map((link) => {
    const support = describeLink({ support: link.support }).label;
    const from = record.nodes[indexes.get(link.from)];
    const to = record.nodes[indexes.get(link.to)];
    return {
      notes: [...notesFor(link.from, from), ...notesFor(link.to, to)],
      from: plainText(from.label),
      to: plainText(to.label),
      fromShort: shortNodeLabel(from),
      toShort: shortNodeLabel(to),
      support: support[0].toUpperCase() + support.slice(1),
      condition: link.relation === 'condition',
      mechanism: plainText(link.mechanism ?? ''),
      assumptions: (link.assumptions ?? []).map(plainText).filter(Boolean),
      evidence: (link.evidence ?? []).map(({ title, url }) => ({ title: plainText(title), url })).filter(({ title }) => title),
    };
  });
}

// How many links have each support, in the order of the support scale.
export function supportCounts(record) {
  const order = [...supportStyles.values(), notAssessed].map(({ label }) => label);
  const counts = new Map(order.map((label) => [label, 0]));
  for (const link of record.links) {
    const { label } = supportStyles.get(link.support) ?? notAssessed;
    counts.set(label, counts.get(label) + 1);
  }
  return order.filter((label) => counts.get(label) > 0).map((label) => ({ label, count: counts.get(label) }));
}

export function tocToText(record) {
  const indexes = indexNodes(record);
  return record.links.map((link) => {
    const from = plainText(record.nodes[indexes.get(link.from)].label);
    const to = plainText(record.nodes[indexes.get(link.to)].label);
    const { label } = describeLink(link);
    const support = label[0].toUpperCase() + label.slice(1);
    const mechanism = plainText(link.mechanism ?? '');
    const assumptions = (link.assumptions ?? []).map(plainText).filter(Boolean).join('; ');
    const evidence = (link.evidence ?? []).map(({ title }) => plainText(title)).filter(Boolean).join(', ');
    return [
      sentence(`${from} → ${to}`),
      sentence(support),
      mechanism && sentence(`How: ${mechanism}`),
      assumptions && sentence(`Assumes: ${assumptions}`),
      evidence && sentence(`Evidence: ${evidence}`),
    ].filter(Boolean).join(' ');
  }).join('\n');
}
