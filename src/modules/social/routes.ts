import { Router, Request, Response } from 'express';
import { authenticateToken } from '../../middleware/auth.js';
import { socialService } from './service.js';

export const socialRoutes = Router();
socialRoutes.use(authenticateToken);

const wrap =
  (fn: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (err: any) {
      res.status(err.statusCode || err.status || 500).json({ success: false, error: err.message });
    }
  };

socialRoutes.get('/leads', wrap((req) =>
  socialService.list({
    platform: req.query.platform as string | undefined,
    status: req.query.status as string | undefined,
    minScore: req.query.minScore ? Number(req.query.minScore) : undefined,
  })
));
socialRoutes.patch('/leads/:id', wrap((req) => socialService.setStatus(String(req.params.id), req.body?.status)));
socialRoutes.post('/leads/:id/convert', wrap((req) => socialService.convertToLead(String(req.params.id), req.user?.id || 'system')));
socialRoutes.post('/leads/:id/draft', wrap((req) => socialService.draftReply(String(req.params.id), req.body?.offer)));

socialRoutes.get('/watches', wrap(() => socialService.listWatches()));
socialRoutes.post('/watches', wrap((req) => socialService.addWatch(req.body || {})));
socialRoutes.patch('/watches/:id', wrap((req) => socialService.updateWatch(String(req.params.id), req.body || {})));
socialRoutes.delete('/watches/:id', wrap((req) => socialService.deleteWatch(String(req.params.id))));
socialRoutes.post('/scan', wrap((req) => socialService.scan(req.body?.watchId)));
