import { createApi, newProjectKey, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import { parseProjectDraft } from './rules/project-draft.js';
import { allowsTheoryView, PROJECT, THEORY, recordRef, validRkey, validateProjectRecord } from './rules/projects.js';
import { recordsEqual } from './rules/profile.js';
import { diffRecords } from './confirm/diff.js';
import { tocToText } from './rules/toc-mermaid.mjs';
import { guardedSession } from './auth/guarded-session.js';
import { createFunding, fundingRecord } from './funding.js';

// Fields a draft can't change on an existing project: the editor names contributors,
// and the handover fields are written by their own approved actions.
const managed = ['contributors', 'readings', 'movedTo', 'offeredTo', 'movedFrom', 'createdAt'];
export const projectUrl = (did, key) => `https://app.itfti.org/project/${encodeURIComponent(did)}/${encodeURIComponent(key)}`;
const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });
const matchingTheories = (theories, uri, project) => theories.filter(({ record }) =>
  record.project.uri === uri && allowsTheoryView(record.view, project));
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

  async function readVersions(did, uri, project) {
    return matchingTheories(await api.listTheories(did), uri, project)
      .map((entry) => ({ ...entry, uri: uriFor(did, THEORY, entry.key) }));
  }

  async function readUnclaimedProject(did, uri) {
    const ref = recordRef(uri, PROJECT);
    if (ref?.actor !== did) return null;
    const source = await read(did, PROJECT, ref.key);
    return source?.record.unclaimed === true ? source : null;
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
          theories: matchingTheories(theories, uri, record).map(({ key, cid, record: theory }) =>
            ({ key, cid, title: theory.title, view: theory.view, createdAt: theory.createdAt })),
        };
      }),
    };
  }

  async function preparePublish(did, input) {
    const draft = parseProjectDraft(JSON.stringify(input));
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
        if (!Object.hasOwn(project, 'unclaimed') && Object.hasOwn(current.record, 'unclaimed')) {
          project.unclaimed = current.record.unclaimed;
        }
        project.updatedAt = now();
      }
      validateProjectRecord(PROJECT, project);
    }
    if (draft.theoryOfChange) {
      const target = project ?? current.record;
      const view = draft.theoryOfChange.view;
      if (!allowsTheoryView(view, target)) throw new Error('Only stated theories can be published here unless the project is unclaimed.');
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

  async function prepareRemoval(did, key, expectedCid, includeTheories = false, theory = false) {
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) throw new Error('Use the current expectedCid from your account.');
    if (typeof includeTheories !== 'boolean') throw new Error('includeTheories must be a boolean.');
    const collection = theory ? THEORY : PROJECT;
    const current = await read(did, collection, key);
    if (!current || current.cid !== expectedCid) throw changed();
    const projectUri = theory ? current.record.project.uri : uriFor(did, PROJECT, key);
    const projectRef = recordRef(projectUri, PROJECT);
    let theoryProject = null;
    if (theory) {
      if (current.record.view === 'inferred') theoryProject = await readUnclaimedProject(did, projectUri);
      if (projectRef?.actor !== did || !allowsTheoryView(current.record.view, theoryProject?.record)) {
        throw new Error('Only theories for projects in your account can be removed here. Inferred theories require an unclaimed project.');
      }
    }
    const theories = theory
      ? [{ key, uri: uriFor(did, THEORY, key), cid: expectedCid, record: current.record }]
      : includeTheories ? await readVersions(did, projectUri, current.record) : [];
    if (theories.some((entry) => !entry.cid)) throw new Error('The current theory versions could not be verified.');
    return {
      expectedCid,
      candidate: {
        projectKey: projectRef?.key ?? key, projectUri,
        project: theory ? null : current.record,
        current: theory ? theoryProject?.record ?? null : current.record,
        ...(theoryProject && { theoryProjectCid: theoryProject.cid }),
        theory: null, theoryKey: theory ? key : null, theories, diff: [], includeTheories,
      },
    };
  }

  async function assertCurrent(did, action, candidate, expectedCid) {
    if (action === 'theory_unpublish') {
      const found = await read(did, THEORY, candidate.theoryKey);
      if (found?.cid !== expectedCid) throw changed();
      if (found.record.view === 'inferred') {
        const project = await readUnclaimedProject(did, found.record.project.uri);
        if (!project || project.cid !== candidate.theoryProjectCid) throw changed();
      }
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
      const live = await readVersions(did, candidate.projectUri, found.record);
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
          message: 'The project is saved. Some funding entries could not be confirmed. List them with funding_list and publish the missing ones with funding_publish.',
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
    const theories = (await readVersions(did, uri, found.record))
      .sort((a, b) => Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt) || b.key.localeCompare(a.key));
    return { uri, cid: found.cid, record: found.record, theories };
  }

  return { account, list, readPublic, preparePublish, prepareRemoval, assertCurrent, publish, remove, theoryText: tocToText };
}
