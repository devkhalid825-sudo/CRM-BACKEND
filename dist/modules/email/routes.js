import { emailService } from './service.js';
import { Router } from 'express';
import { emailController } from './controller.js';
import { authenticateToken } from '../../middleware/auth.js';
export const emailRoutes = Router();
emailRoutes.use(authenticateToken);
emailRoutes.post('/send', (req, res) => emailController.send(req, res));
emailRoutes.post('/bulk/preview', (req, res) => emailController.bulkPreview(req, res));
emailRoutes.post('/bulk/send', (req, res) => emailController.bulkSend(req, res));
emailRoutes.get('/', (req, res) => emailController.list(req, res));
emailRoutes.post('/:id/refresh-status', (req, res) => emailController.refreshStatus(req, res));
emailRoutes.get('/templates', (req, res) => emailController.getTemplates(req, res));
emailRoutes.post('/templates', (req, res) => emailController.createTemplate(req, res));
emailRoutes.get('/accounts', (req, res) => emailController.getAccounts(req, res));
emailRoutes.post('/accounts', (req, res) => emailController.addAccount(req, res));
emailRoutes.delete('/accounts/:id', async (req, res) => {
    try {
        res.json({ success: true, data: await emailService.removeEmailAccount(req.user?.id, String(req.params.id)) });
    }
    catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});
//# sourceMappingURL=routes.js.map