const nodeIdPattern = /^[a-z0-9-]{1,32}$/;
const nodeKinds = new Set(['activity', 'output', 'outcome', 'impact', 'condition']);
const supportStyles = new Map([
  ['supported', { arrow: '==>', label: 'supported' }],
  ['partly-supported', { arrow: '-->', label: 'partly supported' }],
  ['insufficient', { arrow: '-.->', label: 'insufficient' }],
  ['conflicting', { arrow: '-.->', label: 'conflicting' }],
]);
const notAssessed = { arrow: '-.->', label: 'not assessed' };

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

// The record has already passed lexicon validation. Check its graph here.
export function tocToMermaid(record, { direction = 'LR' } = {}) {
  if (direction !== 'LR' && direction !== 'TD') {
    throw new Error('Invalid Mermaid direction: expected LR or TD');
  }
  const indexes = indexNodes(record);
  const nodes = record.nodes.map(({ kind, label }, index) => {
    const nodeClass = nodeKinds.has(kind) ? kind : 'activity';
    return `n${index}["${escapeMermaid(label)}"]:::${nodeClass}`;
  });
  const links = record.links.map((link) => {
    const { arrow, label } = describeLink(link);
    return `n${indexes.get(link.from)} ${arrow}|"${label}"| n${indexes.get(link.to)}`;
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
