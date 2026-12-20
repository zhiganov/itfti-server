import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { did } from './helpers.js';
import { projectWorld, withProjectServer, call, payload, OWNER, OTHER, KEY, THEORY_KEY, DRAFT, uri, publishedProject, cid } from './project-helpers.js';

// notifications_list: the app's Notifications page for the signed-in account.
// Every account, project and part here is fictional.
const APP = 'https://app.itfti.org';
const PENDING_KEY = '3mwcj3b6uak4a';
const CLAIMED_KEY = '3mwcj3b6uak4b';
const STARTED_KEY = '3mwcj3b6uak4c';
const OTHER_KEY = '3mwcj3b6uak5a';
const TIDE = did('d');
const OFFERER = did('e');
const MAKER = did('f');
const LISTER = did('g');
const HELPER = did('c');
const THEORY_URI = uri(THEORY, THEORY_KEY);

const indexed = (actor, key, handle, displayName, record) =>
  ({ uri: uri(PROJECT, key, actor), did: actor, key, handle, displayName, record, cid: cid(record) });
const page = (name, extra = {}) => ({ $type: PROJECT, name, summary: 'A fictional project.', createdAt: '2026-10-01T00:00:00Z', ...extra });
const part = { $type: 'org.itfti.contribution', project: { name: 'Hill Garden', uri: uri(PROJECT, CLAIMED_KEY) }, role: 'Built the raised beds', kind: 'care', status: 'done', createdAt: '2026-12-10T00:00:00Z' };

function fullWorld() {
  const w = projectWorld();
  w.handles.set('tide-keeper.example.test', TIDE);
  w.state.profiles = { [TIDE]: { handle: 'tide-keeper.example.test', displayName: '' } };
  // OWNER's own pages: one OTHER started from, one not started yet, one a
  // helper says they worked on, and one started from an offer by OFFERER.
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER, updatedAt: '2026-12-01T00:00:00Z' }));
  w.seed(PROJECT, PENDING_KEY, page('Tide Pantry', { offeredTo: TIDE, updatedAt: '2026-12-02T00:00:00Z' }));
  w.seed(PROJECT, CLAIMED_KEY, page('Hill Garden'));
  w.seed(PROJECT, STARTED_KEY, page('Bridge Club', { movedFrom: uri(PROJECT, OTHER_KEY, OFFERER) }));
  w.seed(THEORY, THEORY_KEY, { ...structuredClone(DRAFT.theoryOfChange), $type: THEORY, project: { uri: uri(PROJECT, KEY), cid: w.records.get(uri(PROJECT, KEY)).cid }, createdAt: '2026-11-01T00:00:00Z' });
  w.state.index = {
    projects: [
      indexed(OTHER, OTHER_KEY, 'river-guild.example.test', 'River Guild', page('River Repair', { offeredTo: OWNER, updatedAt: '2026-12-05T00:00:00Z' })),
      indexed(OTHER, '3mwcj3b6uak5b', 'river-guild.example.test', 'River Guild', page('Maple Desk Two', { movedFrom: uri(PROJECT, KEY), updatedAt: '2026-12-06T00:00:00Z' })),
      indexed(OFFERER, OTHER_KEY, 'bridge.example.test', 'Bridge Neighbours', page('Bridge Club', { offeredTo: OWNER, updatedAt: '2026-12-03T00:00:00Z' })),
      indexed(MAKER, '3mwcj3b6uak5c', 'maker.example.test', 'Fictional Mapper', page('Street Atlas', { contributors: [OWNER], unclaimed: true, updatedAt: '2026-12-07T00:00:00Z' })),
      indexed(LISTER, '3mwcj3b6uak5d', 'lister.example.test', 'Fictional Lister', page('Commons Map', { readings: [{ uri: THEORY_URI, cid: 'bafyfictional' }], updatedAt: '2026-12-08T00:00:00Z' })),
    ],
    contributions: [{
      did: HELPER, uri: `at://${HELPER}/org.itfti.contribution/3mwcj3b6uak6a`, cid: '', handle: 'helper.example.test', displayName: 'Fictional Helper', record: part,
    }],
  };
  return w;
}

const group = (result, title) => result.groups.find((g) => g.title === title);

test('notifications_list returns each group with the app’s words, links, dates and steps', async () => {
  const w = fullWorld();
  await withProjectServer(w, async (base) => {
    const result = payload(await call(base, 'notifications_list', {}));
    assert.deepEqual(result.groups.map((g) => g.title), [
      'Waiting for you', 'Waiting for someone else', 'People who say they worked on your projects',
      'Projects that list your reconstruction', 'Projects that name you',
    ]);
    assert.equal(result.message, undefined);
    assert.equal(result.note, 'This list comes from the public project index, so a change can take a few minutes to show.');

    const step = group(result, 'Waiting for you');
    assert.deepEqual(step.events, [{
      type: 'waiting', text: 'River Guild started their page from Maple Desk: Maple Desk Two.',
      links: [{ text: 'Maple Desk Two', url: `${APP}/project/river-guild.example.test/3mwcj3b6uak5b` }],
      step: { label: 'Mark Maple Desk moved', url: `${APP}/projects/edit/${KEY}#handover` },
      date: '6 December 2026', at: '2026-12-06T00:00:00.000Z',
    }, {
      type: 'offer', text: 'River Repair, offered by River Guild.',
      links: [{ text: 'River Repair', url: `${APP}/project/river-guild.example.test/${OTHER_KEY}` }],
      step: { label: 'Start your page from River Repair', url: `${APP}/projects/edit/new?from=${encodeURIComponent(uri(PROJECT, OTHER_KEY, OTHER))}` },
      date: '5 December 2026', at: '2026-12-05T00:00:00.000Z',
    }]);

    const others = group(result, 'Waiting for someone else');
    assert.equal(others.hint, 'Nothing to do yet.');
    assert.deepEqual(others.events.map(({ type, text, badge, step: s, links }) => ({ type, text, badge, step: s, links })), [{
      type: 'offer', text: 'Bridge Club, offered by Bridge Neighbours.', badge: 'Waiting for Bridge Neighbours',
      step: { label: 'Open your page', url: `${APP}/projects/edit/${STARTED_KEY}` },
      links: [{ text: 'Bridge Club', url: `${APP}/project/bridge.example.test/${OTHER_KEY}` }],
    }, {
      type: 'pending', text: 'Tide Pantry', badge: 'Offered to @tide-keeper.example.test: not started', step: undefined,
      links: [{ text: 'Tide Pantry', url: `${APP}/projects/edit/${PENDING_KEY}` }],
    }]);

    const claims = group(result, 'People who say they worked on your projects');
    assert.equal(claims.hint, 'Each person published this from their own account. Your page doesn’t name them yet.');
    assert.equal(claims.events.length, 1);
    assert.equal(claims.events[0].text, 'Fictional Helper (@helper.example.test) says they worked on Hill Garden: Built the raised beds.');
    assert.deepEqual(claims.events[0].person, { did: HELPER, handle: 'helper.example.test' });
    assert.deepEqual(claims.events[0].links[0], { text: 'Fictional Helper (@helper.example.test)', url: `${APP}/profile/${encodeURIComponent(HELPER)}` });
    assert.equal(claims.events[0].links[1].text, 'Hill Garden');
    assert.equal(claims.events[0].links[1].url, `${APP}/project/maple-desk.example.test/${CLAIMED_KEY}`, 'your own page by your handle (#95)');
    assert.deepEqual(claims.events[0].step, {
      label: 'Name them as a contributor', url: `${APP}/projects/edit/${CLAIMED_KEY}?contributor=${encodeURIComponent(HELPER)}#contributors`,
    });
    assert.equal(claims.events[0].date, '10 December 2026');

    const listed = group(result, 'Projects that list your reconstruction');
    assert.deepEqual(listed.events.map(({ text, links }) => ({ text, links })), [{
      text: `Commons Map lists your reconstruction “${DRAFT.theoryOfChange.title}”.`,
      links: [{ text: 'Commons Map', url: `${APP}/project/lister.example.test/3mwcj3b6uak5d` }],
    }]);

    const named = group(result, 'Projects that name you');
    assert.deepEqual(named.events.map(({ text, badge, step: s }) => ({ text, badge, step: s })), [{
      text: 'Street Atlas names you as a contributor.', badge: 'Made by Fictional Mapper (@maker.example.test)',
      step: { label: 'Confirm your part in Street Atlas', url: `${APP}/contributions/new?project=${encodeURIComponent(uri(PROJECT, '3mwcj3b6uak5c', MAKER))}` },
    }]);
  });
});

test('a part already published means the named row offers no step', async () => {
  const w = fullWorld();
  w.seed('org.itfti.contribution', '3mwcj3b6uak7a', { ...part, project: { name: 'Street Atlas', uri: uri(PROJECT, '3mwcj3b6uak5c', MAKER) } });
  await withProjectServer(w, async (base) => {
    const [row] = group(payload(await call(base, 'notifications_list', {})), 'Projects that name you').events;
    assert.equal(row.text, 'Street Atlas names you as a contributor.');
    assert.equal(row.step, undefined);
  });
});

test('an account with nothing returns empty groups and the app’s empty message', async () => {
  const w = projectWorld();
  await withProjectServer(w, async (base) => {
    const result = payload(await call(base, 'notifications_list', {}));
    assert.equal(result.message, 'Nothing needs you right now.');
    assert.equal(result.groups.length, 5);
    for (const g of result.groups) assert.deepEqual(g.events, [], g.title);
  });
});

test('if the contributions index fails, the rest still shows', async () => {
  const w = fullWorld();
  w.state.index.failContributions = true;
  await withProjectServer(w, async (base) => {
    const result = payload(await call(base, 'notifications_list', {}));
    const claims = group(result, 'People who say they worked on your projects');
    assert.deepEqual(claims.events, []);
    // A failed read isn't "nobody": the group says so, in the app's words (#103).
    assert.equal(claims.unavailable, 'Couldn’t load people who say they worked on your projects.');
    assert.equal(result.message, undefined);
    assert.equal(group(result, 'Waiting for you').events.length, 2);
    assert.equal(group(result, 'Projects that name you').events.length, 1);
  });
});

test('if the project index fails, the tool says so in the app’s words', async () => {
  const w = fullWorld();
  w.state.index.failProjects = true;
  await withProjectServer(w, async (base) => {
    const response = await call(base, 'notifications_list', {});
    assert.equal(response.body.result.isError, true);
    assert.equal(response.body.result.content[0].text, 'Couldn’t load. Your projects are unchanged.');
  });
});

test('notifications_list needs sign-in and reads only the signed-in account', async () => {
  const w = fullWorld();
  await withProjectServer(w, async (base) => {
    const anonymous = await call(base, 'notifications_list', {}, null);
    assert.notEqual(anonymous.status, 200);
    // OTHER holds nothing in the account store here, so its list differs from OWNER's.
    const other = payload(await call(base, 'notifications_list', {}, 'other-owner'));
    assert.equal(group(other, 'Waiting for you').events.length, 0);
  });
});
