import {
  prowlarrSettings, saveProwlarrSettings,
  prowlarrIndexers, prowlarrSearch, prowlarrSearchWithLanguages,
  scheduleSettings, saveScheduleSettings, runScheduledSearch, getOpenRequests,
} from '../prowlarr.js';
import { getById as getRequestById } from '../requests.js';
import { requireAdmin } from '../admin.js';

export function mountProwlarr(app, { wrap }) {
  app.get('/api/prowlarr/settings', requireAdmin, (req, res) => {
    res.json(prowlarrSettings());
  });

  app.post('/api/prowlarr/settings', requireAdmin, (req, res) => {
    try {
      res.json(saveProwlarrSettings(req.body));
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  // Test the connection and return how many indexers are reachable.
  app.get('/api/prowlarr/status', requireAdmin, wrap(async (req, res) => {
    const settings = prowlarrSettings();
    if (!settings.configured) return res.json({ ok: false, error: 'Not configured.' });
    try {
      const indexers = await prowlarrIndexers();
      res.json({ ok: true, indexers: Array.isArray(indexers) ? indexers.length : 0 });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));

  app.get('/api/prowlarr/indexers', requireAdmin, wrap(async (req, res) => {
    const indexers = await prowlarrIndexers();
    res.json({ indexers });
  }));

  app.get('/api/prowlarr/search', requireAdmin, wrap(async (req, res) => {
    if (!req.query.q) return res.status(400).json({ error: 'Nothing to search for.' });
    const allCategories = req.query.allCategories === '1';
    const indexerId = req.query.indexerId ? Number(req.query.indexerId) : null;
    const languages = req.query.languages
      ? String(req.query.languages).split(',').map(l => l.trim()).filter(Boolean)
      : [];
    const results = await prowlarrSearchWithLanguages(req.query.q, { allCategories, indexerId }, languages);
    res.json({ results });
  }));

  app.get('/api/prowlarr/schedule', requireAdmin, (req, res) => {
    res.json(scheduleSettings());
  });

  app.post('/api/prowlarr/schedule', requireAdmin, (req, res) => {
    try {
      res.json(saveScheduleSettings(req.body));
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/prowlarr/schedule/run', requireAdmin, wrap(async (req, res) => {
    const result = await runScheduledSearch();
    res.json(result);
  }));

  app.get('/api/prowlarr/requests', requireAdmin, (req, res) => {
    res.json({ requests: getOpenRequests() });
  });

  app.post('/api/requests/:id/search', requireAdmin, wrap(async (req, res) => {
    const request = getRequestById(Number(req.params.id));
    if (!request) return res.status(404).json({ error: 'Not found' });
    const { languages, indexerId: rawId } = scheduleSettings();
    const q = request.author ? request.title + " " + request.author : request.title;
    const results = await prowlarrSearchWithLanguages(q, { indexerId: rawId || null }, languages);
    res.json({ results: results.slice(0, 10) });
  }));
}
