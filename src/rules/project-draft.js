import { Lexicons } from '@atproto/lexicon';
import project from '../lexicons/org.itfti.project.json' with { type: 'json' };
import theory from '../lexicons/org.itfti.theoryOfChange.json' with { type: 'json' };
import definitions from '../lexicons/org.itfti.defs.json' with { type: 'json' };
import strongRef from '../lexicons/com.atproto.repo.strongRef.json' with { type: 'json' };
import funding from '../lexicons/org.itfti.funding.json' with { type: 'json' };
import { DRAFT_MAX_BYTES } from './draft.js';
import { normaliseArea } from './profile.js';
import { FUNDING, INFERRED_ON_GUILD, validateProjectRecord } from './projects.js';
import { tocToMermaid } from './toc-mermaid.mjs';

const format = 'itf.project-draft/0.1-local';
const wrapperFields = new Set(['format', 'project', 'theoryOfChange', 'funding', 'projectUri', 'guildUri']);
const lexicons = new Lexicons([project, theory, definitions, strongRef]);
export const MAX_DRAFT_FUNDING = 20;
const fundingOmitted = ['project', 'createdAt', 'updatedAt'];
const textEncoder = new TextEncoder();
// A TID has 13 characters; the first has a smaller alphabet.
const projectUriPattern = /^at:\/\/[^/]+\/org\.itfti\.project\/[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
// A guild has one org.itfti.group record, at key "self" (#178).
const guildUriPattern = /^at:\/\/[^/]+\/org\.itfti\.group\/self$/;
const theoryUriPattern = /^at:\/\/[^/]+\/org\.itfti\.theoryOfChange\/[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

// Supply the record-managed fields only to the validator.
const placeholderDate = '1970-01-01T00:00:00Z';
const placeholderProject = {
  uri: 'at://did:web:placeholder.invalid/org.itfti.project/3mwcj3b6uak2f',
  cid: 'bafkreifoetmfh2grx6ewkt4yojsikrgywjy3ruhph3hxf5w3bozatxwg3q',
};
const parts = {
  // The holder writes offeredTo and movedTo with their own approval; contributors
  // are named in the editor, never by a draft.
  project: { schema: project, omitted: ['createdAt', 'updatedAt', 'movedTo', 'offeredTo', 'contributors'] },
  theoryOfChange: { schema: theory, omitted: ['project', 'createdAt', 'updatedAt'] },
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkProjectUri(uri, problems) {
  if (typeof uri !== 'string' || !projectUriPattern.test(uri)) {
    problems.push('projectUri must be an at:// URI for one org.itfti.project record with a TID key.');
    return;
  }
  const checked = lexicons.validate(strongRef.id, { ...placeholderProject, uri });
  if (!checked.success) problems.push(`projectUri: ${checked.error.message}`);
}

// A draft for a guild holds only the guild's own theory of change (#178).
function checkGuildUri(draft, problems) {
  const uri = draft.guildUri;
  if (typeof uri !== 'string' || !guildUriPattern.test(uri)) {
    problems.push('guildUri must be an at:// URI for one org.itfti.group record with the key self.');
  } else {
    const checked = lexicons.validate(strongRef.id, { ...placeholderProject, uri });
    if (!checked.success) problems.push(`guildUri: ${checked.error.message}`);
  }
  for (const name of ['project', 'funding', 'projectUri']) {
    if (Object.hasOwn(draft, name)) problems.push(`guildUri is for a guild's theory of change, so leave out ${name}.`);
  }
  if (!Object.hasOwn(draft, 'theoryOfChange')) problems.push("guildUri is for a guild's theory of change, so include theoryOfChange.");
  else if (isObject(draft.theoryOfChange) && Object.hasOwn(draft.theoryOfChange, 'view') && draft.theoryOfChange.view !== 'stated') {
    problems.push(`theoryOfChange: ${INFERRED_ON_GUILD}`);
  }
}

// Each funding entry becomes its own record once the project exists.
function checkFunding(entries, problems) {
  if (!Array.isArray(entries) || !entries.length) {
    problems.push('funding must be a list with at least one entry.');
    return;
  }
  if (entries.length > MAX_DRAFT_FUNDING) problems.push(`funding: include at most ${MAX_DRAFT_FUNDING} entries.`);
  const properties = funding.defs.main.record.properties;
  entries.slice(0, MAX_DRAFT_FUNDING).forEach((entry, index) => {
    const label = `funding ${index + 1}`;
    if (!isObject(entry)) {
      problems.push(`${label} must be a JSON object.`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!Object.hasOwn(properties, key) || fundingOmitted.includes(key)) {
        problems.push(`${label}: field ${JSON.stringify(key)} is not allowed in a draft.`);
      }
    }
    try {
      validateProjectRecord(FUNDING, { ...entry, $type: FUNDING, project: placeholderProject.uri, createdAt: placeholderDate });
    } catch (error) {
      problems.push(`${label}: ${error.message}`);
    }
  });
}

// A page started from an offered one is a new project its new owner runs. The
// editor checks the offer itself against the signed-in account.
function checkHandover(draft, problems) {
  const { movedFrom, readings } = draft.project;
  if (movedFrom !== undefined) {
    if (typeof movedFrom !== 'string' || !projectUriPattern.test(movedFrom)) {
      problems.push('project: movedFrom must be an at:// URI for one org.itfti.project record with a TID key.');
    }
    if (Object.hasOwn(draft, 'projectUri')) problems.push('project: movedFrom starts a new page, so leave out projectUri.');
  }
  if (Array.isArray(readings)) {
    readings.forEach((reading, index) => {
      if (isObject(reading) && typeof reading.uri === 'string' && !theoryUriPattern.test(reading.uri)) {
        problems.push(`project: reconstruction ${index + 1} in readings must point to one org.itfti.theoryOfChange record.`);
      }
    });
  }
}

// The caller resolves projectUri or guildUri ownership and checks it against
// the editor route.
export function parseProjectDraft(text) {
  if (typeof text !== 'string') throw new Error('Choose a JSON project draft.');
  if (text.length > DRAFT_MAX_BYTES || textEncoder.encode(text).length > DRAFT_MAX_BYTES) {
    throw new Error(`The project draft is too large. Use at most ${DRAFT_MAX_BYTES.toLocaleString('en')} bytes.`);
  }
  let draft;
  try { draft = JSON.parse(text); } catch { throw new Error('The project draft is not valid JSON.'); }
  if (!isObject(draft)) throw new Error('The draft must be a JSON object.');

  const problems = [];
  for (const key of Object.keys(draft)) {
    if (!wrapperFields.has(key)) problems.push(`Unknown draft field ${JSON.stringify(key)}.`);
  }
  if (draft.format !== format) problems.push(`format must be "${format}".`);
  if (!['project', 'theoryOfChange', 'funding'].some((name) => Object.hasOwn(draft, name))) {
    problems.push('Include project, theoryOfChange, funding, or more than one of them.');
  }
  if (Object.hasOwn(draft, 'funding')) checkFunding(draft.funding, problems);
  if (Object.hasOwn(draft, 'projectUri')) checkProjectUri(draft.projectUri, problems);
  if (Object.hasOwn(draft, 'guildUri')) checkGuildUri(draft, problems);
  if (isObject(draft.project)) checkHandover(draft, problems);

  for (const [name, { schema, omitted }] of Object.entries(parts)) {
    if (!Object.hasOwn(draft, name)) continue;
    const part = draft[name];
    if (!isObject(part)) {
      problems.push(`${name} must be a JSON object.`);
      continue;
    }
    const properties = schema.defs.main.record.properties;
    for (const key of Object.keys(part)) {
      if (!Object.hasOwn(properties, key) || omitted.includes(key)) {
        problems.push(`${name}: field ${JSON.stringify(key)} is not allowed in a draft.`);
      }
    }
    const candidate = { ...part, $type: schema.id, createdAt: placeholderDate };
    if (name === 'project' && Object.hasOwn(part, 'areas')) {
      if (!Array.isArray(part.areas) || !part.areas.every((area) => typeof area === 'string')) {
        problems.push('project: Areas of impact must be an array of strings.');
        continue;
      }
      candidate.areas = [...new Set(part.areas.map(normaliseArea).filter(Boolean))];
      part.areas = candidate.areas;
    }
    if (name === 'theoryOfChange') candidate.project = placeholderProject;
    try {
      if (name === 'project') validateProjectRecord(schema.id, candidate);
      else {
        lexicons.assertValidRecord(schema.id, candidate);
        tocToMermaid(candidate);
      }
    } catch (error) {
      problems.push(`${name}: ${error.message}`);
    }
  }
  if (problems.length) {
    // Graph errors can quote draft text. Keep each problem on one line.
    throw new Error(problems.map((problem) => problem.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, ' ')).join('\n'));
  }
  return draft;
}
