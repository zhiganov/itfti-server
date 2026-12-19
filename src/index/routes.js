import { Router } from 'express';
import { validDid } from '../rules/profile.js';

// The project search a query asks for. Shared with the local reader that
// answers the server's own index reads (local-index.js).
export function projectSearch(query) {
  const text = (value) => (typeof value === 'string' ? value : undefined);
  const { q, area, limit, cursor, offeredTo, movedFrom, contributor, readingsBy } = query;
  return {
    q: typeof q === 'string' ? q : '',
    area: text(area), limit: text(limit), cursor: text(cursor),
    offeredTo: text(offeredTo), movedFrom: text(movedFrom), contributor: text(contributor),
    readingsBy: text(readingsBy),
  };
}
// CSV for the funding download: a header row, then one row per entry. Cells
// that could start a spreadsheet formula are prefixed with an apostrophe.
const CSV_COLUMNS = [
  ['funder', (row) => row.funder.name], ['funder_website', (row) => row.funder.website], ['funder_host', (row) => row.funder.host],
  ['project', (row) => row.project.name], ['project_uri', (row) => row.project.uri], ['unclaimed', (row) => (row.project.unclaimed ? 'yes' : 'no')],
  ['programme', (row) => row.programme], ['year', (row) => row.year], ['kind', (row) => row.kind],
  ['amount', (row) => row.amount?.value], ['currency', (row) => row.amount?.currency],
  ['stated_by', (row) => row.handle], ['stated_by_did', (row) => row.did], ['evidence', (row) => row.evidence], ['record_uri', (row) => row.uri],
];
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
export function fundingCsv(rows) {
  return [CSV_COLUMNS.map(([name]) => name).join(','), ...rows.map((row) => CSV_COLUMNS.map(([, get]) => csvCell(get(row))).join(','))].join('\r\n') + '\r\n';
}

export const HOLDER_ERROR = 'Use the holder account DID, such as did:plc:example.';

// Public, read-only profile and project API. CORS is open for these GETs and nothing else.
export function createIndexRoutes({ profileIndex, projectIndex, fundingIndex, supportsIndex, contributionIndex }) {
  const router = Router();

  router.use(['/api/profiles', '/api/projects', '/api/funders', '/api/funding', '/api/supports', '/api/contributions', '/api/areas'], (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    next();
  });

  router.get('/api/profiles', (req, res) => {
    const { q, area, limit, cursor } = req.query;
    res.json(
      profileIndex.search({
        q: typeof q === 'string' ? q : '',
        area: typeof area === 'string' ? area : undefined,
        limit: typeof limit === 'string' ? limit : undefined,
        cursor: typeof cursor === 'string' ? cursor : undefined,
      }),
    );
  });

  if (projectIndex) {
    router.get('/api/projects', (req, res) => {
      res.json(projectIndex.search(projectSearch(req.query)));
    });
  }

  if (fundingIndex) {
    // One funder's awarded funding, as the projects that hold it state it.
    router.get('/api/funders/:host', (req, res) => {
      const { host } = req.params;
      if (!/^[a-z0-9.-]{1,253}$/i.test(host) || !host.includes('.')) {
        return res.status(400).json({ error: 'Use the funder website host, such as example.org.' });
      }
      const { limit, cursor } = req.query;
      res.json(fundingIndex.byFunder(host, {
        limit: typeof limit === 'string' ? limit : undefined,
        cursor: typeof cursor === 'string' ? cursor : undefined,
      }));
    });
  }

  if (fundingIndex) {
    // Who funds what (itfti-website#220): every awarded entry, a page at a time.
    router.get('/api/funding', (req, res) => {
      const text = (value) => (typeof value === 'string' ? value : undefined);
      const { funder, year, kind, limit, cursor } = req.query;
      res.json(fundingIndex.ledger({ funder: text(funder), year: text(year), kind: text(kind), limit: text(limit), cursor: text(cursor) }));
    });
    // The same rows in full, to download. Each carries its record address, so
    // every number can be checked against its source.
    router.get('/api/funding/download.json', (req, res) => {
      res.set('Content-Disposition', 'attachment; filename="itfti-funding.json"');
      res.json({ source: 'ItFtI: awarded funding as projects state it in their own org.itfti.funding records', generatedAt: new Date().toISOString(), entries: fundingIndex.rows() });
    });
    router.get('/api/funding/download.csv', (req, res) => {
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="itfti-funding.csv"');
      res.send(fundingCsv(fundingIndex.rows()));
    });
  }

  if (supportsIndex) {
    // The guilds that say they support one project page (itfti-website#162).
    router.get('/api/supports', (req, res) => {
      const { project } = req.query;
      const found = typeof project === 'string' && project.length <= 3000 ? supportsIndex.byProject(project) : null;
      if (!found) {
        return res.status(400).json({ error: 'Use a project page record URI, such as at://did:plc:example/org.itfti.project/<key>.' });
      }
      res.json(found);
    });
  }

  if (contributionIndex) {
    // People who say they worked on a project page the holder holds, and
    // whom the page doesn't name yet (itfti-website#202).
    router.get('/api/contributions', (req, res) => {
      const { holder } = req.query;
      const found = typeof holder === 'string' ? contributionIndex.forHolder(holder) : null;
      if (!found) return res.status(400).json({ error: HOLDER_ERROR });
      res.json(found);
    });
  }

  router.get('/api/areas', (req, res) => {
    res.json({ areas: profileIndex.listAreas(projectIndex?.areaCounts()) });
  });

  router.get('/api/profiles/:did', (req, res) => {
    const { did } = req.params;
    if (!validDid(did)) return res.status(400).json({ error: 'Use a valid ATProto DID.' });
    const found = profileIndex.get(did);
    if (!found) return res.status(404).json({ error: 'No profile found.' });
    res.json(found);
  });

  return router;
}
