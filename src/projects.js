import { createApi, newProjectKey, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import { parseProjectDraft } from './rules/project-draft.js';
import { allowsNewTheory, allowsTheoryView, guildSubject, INFERRED_ON_CLAIMED, PROJECT, STATED_ON_UNCLAIMED, THEORY, recordRef, theoriesForPage, validRkey, validateProjectRecord } from './rules/projects.js';
import { guildName, guildRecordUri } from './rules/guilds.js';
import { recordsEqual } from './rules/profile.js';
import { diffRecords } from './confirm/diff.js';
import { tocToText } from './rules/toc-mermaid.mjs';
import { guardedSession } from './auth/guarded-session.js';
import { createFunding, fundingRecord } from './funding.js';
import { guildUrl, projectUrl } from './pageUrls.js';

// A guild's own theory of change (itfti-website#178): an org.itfti.theoryOfChange
// record whose project is the guild's org.itfti.group record at key "self".
// project_publish takes it as a draft with guildUri; theory_unpublish removes
// one. Diagrams are always approved in the browser.
export const GUILD_THEORY_ACTIONS = new Set(['guild_theory_publish', 'guild_theory_unpublish']);

// Fields a draft can't change on an existing project: the editor names contributors,
// and the handover fields are written by their own approved actions.
const managed = ['contributors', 'readings', 'movedTo', 'offeredTo', 'movedFrom', 'createdAt'];
const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });
// Every theory version that belongs to a page, shown on it or not, so the
// holder can always list, remove or leave them behind (itfti-website#145).
const pageTheories = (theories, uri) => theoriesForPage(theories, uri);
// Newest first, as a page lists its versions.
const newestFirst = (a, b) => Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt) || b.key.localeCompare(a.key);
const theoryKind = (record) => record.focus === 'flywheel' ? 'flywheel' : 'impact';
const NO_GUILD = 'Your account has no guild yet. Publish it with guild_publish first.';
// Reads and writes use the app's pinned API, with the server's destination guard.
// The API is injectable so tests never need a real account.
export function createProjects({ api = createApi(guardFetcher()), now = () => new Date().toISOString(), newKey = newProjectKey } = {}) {
  const funding = createFunding({ api, now, newKey });
  async function read(did, collection, key) {
    if (!validRkey(key)) throw new Error('Use a valid record key.');
    const found = await (collection === PROJECT ? api.readProject(did, key) : api.readTheory(did, key));
    if (found) validateProjectRecord(collection, found.record);
    return found;
  }

  async function account(did) {
    try {
      const { handle, displayName } = await api.readIdentity(did);
      return { did, handle, ...(displayName && { displayName }) };
    } catch {
      return { did, handle: did };
    }
  }

  async function readVersions(did, uri) {
    return pageTheories(await api.listTheories(did), uri)
      .map((entry) => ({ ...entry, uri: uriFor(did, THEORY, entry.key) }));
  }



  // The page offered to `did` that a draft starts from (movedFrom). The holder
  // must have offered it to this account, and it must not have moved.
  async function readOffered(did, movedFrom) {
    const ref = recordRef(movedFrom, PROJECT);
    const holder = ref && await api.resolveDid(ref.actor).catch(() => null);
    if (!holder) throw new Error('The account that holds the page in movedFrom could not be found.');
    if (holder === did) throw new Error('movedFrom names a page already in your account.');
    const found = await api.readProject(holder, ref.key);
    if (!found) throw new Error('No published page at the movedFrom address.');
    const record = validateProjectRecord(PROJECT, found.record);
    if (record.movedTo) throw new Error(`${record.name} has already moved to another account.`);
    if (record.offeredTo !== did) {
      throw new Error(`${record.name} isn’t offered to your account. Its holder offers it with project_offer or in the app.`);
    }
    return { uri: uriFor(holder, PROJECT, ref.key), did: holder, key: ref.key, cid: found.cid, record };
  }

  async function list(did) {
    const [projects, theories] = await Promise.all([api.listProjects(did), api.listTheories(did)]);
    return {
      projects: projects.map(({ key, cid, record }) => {
        const uri = uriFor(did, PROJECT, key);
        return {
          key, uri, cid, name: record.name, status: record.status ?? null, unclaimed: record.unclaimed === true,
          ...(record.offeredTo && { offeredTo: record.offeredTo }),
          ...(record.movedFrom && { movedFrom: record.movedFrom }),
          ...(record.movedTo && { movedTo: record.movedTo }),
          theories: pageTheories(theories, uri).map(({ key, cid, record: theory }) =>
            ({ key, cid, title: theory.title, view: theory.view, focus: theory.focus === 'flywheel' ? 'flywheel' : 'impact', createdAt: theory.createdAt, shown: allowsTheoryView(theory.view, record) })),
        };
      }),
    };
  }

  async function preparePublish(did, input) {
    // An empty value clears an optional field: "" for text or a link, [] for a
    // list. A link can't be "" in a record, so empty text is taken out before
    // the draft is checked and cleared after the merge.
    const clear = new Set();
    let source = input;
    if (input && typeof input === 'object' && input.project && typeof input.project === 'object' && !Array.isArray(input.project)) {
      const project = { ...input.project };
      for (const [field, value] of Object.entries(project)) {
        if (field === 'name' || (managed.includes(field) && field !== 'readings')) continue;
        if (value === '' || (Array.isArray(value) && value.length === 0)) {
          clear.add(field);
          if (value === '') delete project[field];
        }
      }
      source = { ...input, project };
    }
    const draft = parseProjectDraft(JSON.stringify(source));
    if (Object.hasOwn(draft, 'guildUri')) return prepareGuildTheory(did, draft);
    // Readings change only with project_readings, which checks each one. A page
    // started from an offered one may list its own, as in the app.
    if (draft.project && Object.hasOwn(draft.project, 'readings') && !draft.project.movedFrom) {
      throw new Error('project: field "readings" is not allowed in a draft. Use project_readings.');
    }
    const ref = draft.projectUri && recordRef(draft.projectUri, PROJECT);
    if (ref && ref.actor !== did) throw new Error('projectUri must belong to the signed-in account.');
    if (!ref && !draft.project) throw new Error('A new project needs its project fields.');
    const key = ref?.key ?? newKey();
    const current = ref ? await read(did, PROJECT, key) : null;
    if (ref && !current) throw changed();
    const offered = draft.project?.movedFrom ? await readOffered(did, draft.project.movedFrom) : null;
    let project = null;
    if (draft.project) {
      project = { ...draft.project, $type: PROJECT, createdAt: current?.record.createdAt ?? now() };
      if (offered) {
        // A page started from an offered one keeps its contributors, and its
        // readings unless the draft lists its own.
        project.movedFrom = offered.uri;
        if (offered.record.contributors?.length) project.contributors = structuredClone(offered.record.contributors);
        if (!Object.hasOwn(draft.project, 'readings') && offered.record.readings?.length) project.readings = structuredClone(offered.record.readings);
      }
      if (current) {
        for (const field of managed) {
          if (field === 'readings' && Object.hasOwn(draft.project, 'readings')) continue;
          if (Object.hasOwn(current.record, field)) project[field] = structuredClone(current.record[field]);
          else if (field !== 'createdAt') delete project[field];
        }
        // An edit changes only the fields the draft names, as the app's import
        // and the profile tool do. The rest, the unclaimed flag included, stay.
        for (const [field, value] of Object.entries(current.record)) {
          if (field === '$type' || field === 'updatedAt' || managed.includes(field) || Object.hasOwn(draft.project, field) || clear.has(field)) continue;
          project[field] = structuredClone(value);
        }
        project.updatedAt = now();
      }
      for (const field of clear) delete project[field];
      validateProjectRecord(PROJECT, project);
    }
    if (draft.theoryOfChange) {
      const target = project ?? current.record;
      const view = draft.theoryOfChange.view;
      // A new theory must fit the page; published ones keep showing as they are.
      if (!allowsNewTheory(view, target)) throw new Error(view === 'inferred' ? INFERRED_ON_CLAIMED : STATED_ON_UNCLAIMED);
      if (view === 'inferred' && target.movedTo) throw new Error('This project moved. Publish theories from the account that holds its new record.');
    }
    const projectUri = uriFor(did, PROJECT, key);
    // Funding entries are written after the project, one record each. Check
    // them now against the project they will belong to.
    const fundingEntries = draft.funding ? structuredClone(draft.funding) : [];
    for (const entry of fundingEntries) fundingRecord(entry, projectUri, project ?? current.record, { now: now() });
    const candidate = {
      projectKey: key, projectUri,
      project, current: current?.record ?? null, fundingEntries,
      theory: draft.theoryOfChange ? structuredClone(draft.theoryOfChange) : null,
      theoryKey: draft.theoryOfChange ? newKey() : null,
      theories: [], diff: project ? diffRecords(current?.record ?? null, project) : [],
      ...(offered && { offered: { uri: offered.uri, did: offered.did, key: offered.key, name: offered.record.name, holder: await account(offered.did) } }),
    };
    return { candidate, expectedCid: current?.cid ?? null };
  }

  // The guild record in the signed-in account, with the name its page shows.
  async function readGuild(did) {
    const group = await api.readGroup(did);
    if (!group.record) return null;
    const name = guildName(group.record) || (await account(did)).handle;
    return { uri: guildRecordUri(did), cid: group.cid, record: group.record, name };
  }

  // A draft with guildUri holds only the guild's own (stated) theory: the
  // vendored parser refuses anything else. It must name this account's guild.
  async function prepareGuildTheory(did, draft) {
    const ref = guildSubject(draft.guildUri);
    let owner = null;
    try { owner = ref && await api.resolveDid(ref.actor); } catch { /* Refused below. */ }
    if (owner !== did) throw new Error('The draft must point to the guild in your signed-in account.');
    const guild = await readGuild(did);
    if (!guild) throw new Error(NO_GUILD);
    const theory = structuredClone(draft.theoryOfChange);
    validateProjectRecord(THEORY, { ...theory, $type: THEORY, project: { uri: guild.uri, cid: guild.cid }, createdAt: now() });
    return {
      expectedCid: guild.cid,
      candidate: {
        kind: 'guild-theory', guildUri: guild.uri, guildName: guild.name,
        theory, theoryKey: newKey(), theories: [], diff: [],
      },
    };
  }

  // Usually a version of this account's own guild theory. A record written
  // by another client can name another account's guild: it is still this
  // account's record, so it can be removed here too.
  async function prepareGuildTheoryRemoval(did, key, current) {
    const guildUri = current.record.project.uri;
    let owner = guildSubject(guildUri).actor;
    if (!owner.startsWith('did:')) owner = await api.resolveDid(owner).catch(() => null);
    const guild = owner ? await readGuild(owner).catch(() => null) : null;
    const name = guild?.name ?? (owner ? await account(owner).then(({ handle }) => handle, () => null) : null) ?? guildSubject(guildUri).actor;
    return {
      expectedCid: current.cid,
      candidate: {
        kind: 'guild-theory', guildUri, guildName: name, guildOwner: owner,
        theory: null, theoryKey: key, theories: [{ key, uri: uriFor(did, THEORY, key), cid: current.cid, record: current.record }], diff: [],
      },
    };
  }

  // The guild's theories as its guild page shows them (itfti-website#178): the
  // current theory of change and flywheel, each with its earlier versions.
  async function guildTheories(did, group) {
    const uri = guildRecordUri(did);
    const theories = (await api.listTheories(did))
      .filter(({ record }) => record.project.uri === uri && allowsTheoryView(record.view, group))
      .sort(newestFirst)
      .map(({ key, cid, record }) => ({ key, uri: uriFor(did, THEORY, key), cid, title: record.title, focus: theoryKind(record), createdAt: record.createdAt, record }));
    const [theoryOfChange = null, ...earlier] = theories.filter(({ focus }) => focus === 'impact');
    const [flywheel = null, ...earlierFlywheels] = theories.filter(({ focus }) => focus === 'flywheel');
    const brief = ({ record, ...rest }) => rest;
    return { theoryOfChange, earlierVersions: earlier.map(brief), flywheel, earlierFlywheels: earlierFlywheels.map(brief) };
  }

  const guildTheory = {
    async assertCurrent(did, action, candidate, expectedCid) {
      if (action === 'guild_theory_unpublish') {
        const found = await read(did, THEORY, candidate.theoryKey);
        if (found?.cid !== expectedCid) throw changed();
        return;
      }
      // The theory names one version of the guild record: it must still be current.
      const group = await api.readGroup(did);
      if (!group.record || group.cid !== expectedCid) throw changed();
    },

    async publish(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
      const did = session.sub;
      if (action !== 'guild_theory_publish' || candidate.guildUri !== guildRecordUri(did)) throw new Error('This guild belongs to a different account.');
      const writer = guardedSession(session, canWrite);
      await guildTheory.assertCurrent(did, action, candidate, expectedCid);
      const theory = {
        ...candidate.theory, $type: THEORY,
        project: { uri: candidate.guildUri, cid: expectedCid },
        createdAt: candidate.theory.createdAt ?? now(),
      };
      // Resolve an uncertain earlier create before sending it again.
      const existing = await read(did, THEORY, candidate.theoryKey);
      if (existing) {
        // Only the record this approval prepared counts as already written.
        const { createdAt: _made, ...sent } = theory;
        const { createdAt: _saved, ...saved } = existing.record;
        if (!recordsEqual(saved, sent)) throw changed();
      } else {
        if (!canWrite()) throw new Error('This confirmation ended before the write.');
        const written = await api.createGuildTheory(writer, theory, candidate.theoryKey);
        await verify(did, THEORY, candidate.theoryKey, theory, written);
      }
      return { status: 'approved', uris: [uriFor(did, THEORY, candidate.theoryKey)], publicUrl: guildUrl(did) };
    },

    async remove(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
      const did = session.sub;
      // The theory is this account's record, whichever guild it names.
      if (action !== 'guild_theory_unpublish' || candidate.theories[0]?.uri !== uriFor(did, THEORY, candidate.theoryKey)) {
        throw new Error('This theory belongs to a different account.');
      }
      const writer = guardedSession(session, canWrite);
      await guildTheory.assertCurrent(did, action, candidate, expectedCid);
      if (!canWrite()) throw new Error('This confirmation ended before the write.');
      await api.deleteGuildTheory(writer, candidate.theoryKey, expectedCid);
      if (await read(did, THEORY, candidate.theoryKey)) throw new Error('The theory is still present.');
      return { status: 'approved', uris: [uriFor(did, THEORY, candidate.theoryKey)], publicUrl: guildUrl(candidate.guildOwner ?? did) };
    },
  };

  async function prepareRemoval(did, key, expectedCid, includeTheories = false, theory = false) {
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) throw new Error('Use the current expectedCid from your account.');
    if (typeof includeTheories !== 'boolean') throw new Error('includeTheories must be a boolean.');
    const collection = theory ? THEORY : PROJECT;
    const current = await read(did, collection, key);
    if (!current || current.cid !== expectedCid) throw changed();
    if (theory && guildSubject(current.record.project.uri)) return prepareGuildTheoryRemoval(did, key, current);
    const projectUri = theory ? current.record.project.uri : uriFor(did, PROJECT, key);
    const projectRef = recordRef(projectUri, PROJECT);
    let theoryProject = null;
    if (theory) {
      // Any version that belongs to a page in this account can be removed,
      // including one the page doesn't show.
      if (projectRef?.actor !== did) throw new Error('Only theories for projects in your account can be removed here.');
      theoryProject = await read(did, PROJECT, projectRef.key).catch(() => null);
    }
    const theories = theory
      ? [{ key, uri: uriFor(did, THEORY, key), cid: expectedCid, record: current.record }]
      : includeTheories ? await readVersions(did, projectUri) : [];
    if (theories.some((entry) => !entry.cid)) throw new Error('The current theory versions could not be verified.');
    return {
      expectedCid,
      candidate: {
        projectKey: projectRef?.key ?? key, projectUri,
        project: theory ? null : current.record,
        current: theory ? theoryProject?.record ?? null : current.record,
        theory: null, theoryKey: theory ? key : null, theories, diff: [], includeTheories,
      },
    };
  }

  async function assertCurrent(did, action, candidate, expectedCid) {
    if (action === 'theory_unpublish') {
      const found = await read(did, THEORY, candidate.theoryKey);
      if (found?.cid !== expectedCid) throw changed();
      return;
    }
    if (recordRef(candidate.projectUri, PROJECT)?.actor !== did) throw new Error('This project belongs to a different account.');
    const found = await read(did, PROJECT, candidate.projectKey);
    if ((found?.cid ?? null) !== expectedCid) throw changed();
    if (candidate.offered && !found) {
      const old = await api.readProject(candidate.offered.did, candidate.offered.key);
      if (!old || old.record.offeredTo !== did || old.record.movedTo) {
        throw new ProjectWriteError(`${candidate.offered.holder.displayName || candidate.offered.holder.handle} has withdrawn the offer, or the page has moved. Nothing was published.`, { code: 'InvalidSwap' });
      }
    }
    if (action === 'project_unpublish' && candidate.includeTheories) {
      const live = await readVersions(did, candidate.projectUri);
      const versions = (items) => items.map((t) => `${t.key}:${t.cid}`).sort();
      if (!recordsEqual(versions(live), versions(candidate.theories))) throw changed();
    }
  }

  async function verify(did, collection, key, record, written) {
    const found = await read(did, collection, key);
    if (!found || found.cid !== written.cid || !recordsEqual(found.record, record)) {
      throw new ProjectWriteError('The saved record could not be verified. Check your project before preparing another change.', { uncertain: true });
    }
    return written;
  }

  async function publish(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    const publicUrl = projectUrl(did, candidate.projectKey);
    let project = { uri: candidate.projectUri, cid: expectedCid };
    const uris = [];
    if (candidate.project && action !== 'theory_retry') {
      if (!canWrite()) throw new Error('This confirmation ended before the write.');
      const written = expectedCid
        ? await api.updateProject(writer, candidate.projectKey, candidate.project, expectedCid)
        : await api.createProject(writer, candidate.project, candidate.projectKey);
      project = await verify(did, PROJECT, candidate.projectKey, candidate.project, written);
      uris.push(project.uri);
    }
    if (candidate.theory) {
      const theory = {
        ...candidate.theory, $type: THEORY,
        project: { uri: project.uri, cid: project.cid },
        createdAt: candidate.theory.createdAt ?? now(),
      };
      try {
        // A retry keeps its TID. Resolve an uncertain earlier create before sending it again.
        const existing = await read(did, THEORY, candidate.theoryKey);
        if (existing) {
          if (!recordsEqual(existing.record, theory)) throw changed();
          uris.push(uriFor(did, THEORY, candidate.theoryKey));
        } else {
          if (!canWrite()) throw new Error('This confirmation ended before the write.');
          const written = await api.createTheory(writer, theory, candidate.theoryKey);
          await verify(did, THEORY, candidate.theoryKey, theory, written);
          uris.push(written.uri);
        }
      } catch {
        return {
          status: 'partial', uris, publicUrl,
          message: `${uris.length ? 'The project is saved.' : 'The project is unchanged.'} Its theory of change could not be confirmed. Review the theory before retrying it alone.${candidate.fundingEntries?.length ? ' Its funding entries are published with the retry.' : ''}`,
          retryCandidate: { ...candidate, project: null, current: candidate.project ?? candidate.current, theory, diff: [] },
          projectCid: project.cid,
        };
      }
    }
    if (candidate.fundingEntries?.length) {
      try {
        uris.push(...await funding.publishDraftEntries(session, candidate.fundingEntries, project.uri,
          candidate.project ?? candidate.current, { canWrite }));
      } catch {
        return {
          status: 'partial', uris, publicUrl,
          message: 'The project is saved. Some funding entries could not be confirmed. Ask your agent to publish the missing funding.',
        };
      }
    }
    return { status: 'approved', uris, publicUrl };
  }

  async function remove(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    const uris = [];
    const publicUrl = projectUrl(did, candidate.projectKey);
    if (action === 'project_unpublish') {
      if (!canWrite()) throw new Error('This confirmation ended before the write.');
      await api.deleteProject(writer, candidate.projectKey, expectedCid);
      if (await read(did, PROJECT, candidate.projectKey)) throw new Error('The removed project is still present. Check it before trying again.');
      uris.push(candidate.projectUri);
    }
    for (const theory of candidate.theories) {
      try {
        const current = await read(did, THEORY, theory.key);
        if (current?.cid !== theory.cid) throw changed();
        if (!canWrite()) throw new Error('This confirmation ended before the write.');
        await api.deleteTheory(writer, theory.key, theory.cid);
        if (await read(did, THEORY, theory.key)) throw new Error('The theory is still present.');
        uris.push(theory.uri);
      } catch (error) {
        if (!uris.length) throw error;
        return { status: 'partial', uris, publicUrl, message: 'The project was removed, but some theory versions remain. Other people’s readings were not changed.' };
      }
    }
    return { status: 'approved', uris, publicUrl };
  }

  // A public project as its page shows it: the record, the newest matching
  // theory of change and earlier versions. Null if there is no such project.
  async function readPublic(did, key) {
    const found = await read(did, PROJECT, key);
    if (!found) return null;
    const uri = uriFor(did, PROJECT, key);
    if (found.record.movedTo) return { uri, cid: found.cid, record: found.record, theories: [] };
    // Public reads show what the page shows.
    const theories = (await readVersions(did, uri)).filter(({ record }) => allowsTheoryView(record.view, found.record))
      .sort((a, b) => Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt) || b.key.localeCompare(a.key));
    return { uri, cid: found.cid, record: found.record, theories };
  }

  return { account, list, readPublic, preparePublish, prepareRemoval, assertCurrent, publish, remove, guildTheory, guildTheories, theoryText: tocToText };
}
