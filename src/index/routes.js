import { Router } from 'express';
import { validDid } from '../rules/profile.js';

// Public, read-only profile and project API. CORS is open for these GETs and nothing else.
export function createIndexRoutes({ profileIndex, projectIndex, fundingIndex }) {
  const router = Router();

  router.use(['/api/profiles', '/api/projects', '/api/funders', '/api/areas'], (req, res, next) => {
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
      const { q, area, limit, cursor, offeredTo, movedFrom, contributor, readingsBy } = req.query;
      const text = (value) => (typeof value === 'string' ? value : undefined);
      res.json(
        projectIndex.search({
          q: typeof q === 'string' ? q : '',
          area: text(area), limit: text(limit), cursor: text(cursor),
          offeredTo: text(offeredTo), movedFrom: text(movedFrom), contributor: text(contributor),
          readingsBy: text(readingsBy),
        }),
      );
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
