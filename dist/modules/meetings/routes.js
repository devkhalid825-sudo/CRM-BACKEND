import { Router } from 'express';
import { meetingsController } from './controller.js';
import { authenticateToken } from '../../middleware/auth.js';
export const meetingRoutes = Router();
meetingRoutes.use(authenticateToken);
meetingRoutes.post('/', (req, res) => meetingsController.schedule(req, res));
meetingRoutes.get('/', (req, res) => meetingsController.list(req, res));
meetingRoutes.post('/:id/invite', (req, res) => meetingsController.invite(req, res));
meetingRoutes.patch('/:id/status', (req, res) => meetingsController.update(req, res));
meetingRoutes.patch('/:id', (req, res) => meetingsController.update(req, res));
meetingRoutes.delete('/:id', (req, res) => meetingsController.delete(req, res));
//# sourceMappingURL=routes.js.map