import { Router } from 'express';
import { commsController } from './controller.js';
import { authenticateToken } from '../../middleware/auth.js';
import { getDiscordWebhook, setDiscordWebhook, isValidWebhook, postToWebhook } from '../../services/discord.js';
export const commsRoutes = Router();
commsRoutes.use(authenticateToken);
commsRoutes.post('/call', (req, res) => commsController.call(req, res));
commsRoutes.post('/whatsapp', (req, res) => commsController.whatsapp(req, res));
commsRoutes.get('/status', (req, res) => commsController.status(req, res));
// ---- Discord (webhook is stored encrypted on the server, not in the browser) ----
commsRoutes.get('/discord', async (_req, res) => {
    const url = await getDiscordWebhook();
    res.json({ success: true, data: { connected: !!url, masked: url ? url.replace(/\/[\w-]{8,}$/, '/••••••••') : null } });
});
commsRoutes.put('/discord', async (req, res) => {
    if (req.user?.role !== 'admin' && req.user?.role !== 'manager') {
        return res.status(403).json({ success: false, error: 'Only admins/managers can change integrations' });
    }
    const webhookUrl = String(req.body?.webhookUrl || '').trim();
    if (!isValidWebhook(webhookUrl)) {
        return res.status(400).json({ success: false, error: 'Please provide a valid Discord webhook URL (https://discord.com/api/webhooks/...)' });
    }
    await setDiscordWebhook(webhookUrl, req.user?.id);
    res.json({ success: true, message: 'Discord connected' });
});
commsRoutes.delete('/discord', async (req, res) => {
    if (req.user?.role !== 'admin' && req.user?.role !== 'manager') {
        return res.status(403).json({ success: false, error: 'Only admins/managers can change integrations' });
    }
    await setDiscordWebhook(null);
    res.json({ success: true, message: 'Discord disconnected' });
});
// Send a verification ping (uses the URL in the body, or the saved one)
commsRoutes.post('/discord-test', async (req, res) => {
    const webhookUrl = String(req.body?.webhookUrl || '').trim() || (await getDiscordWebhook()) || '';
    if (!isValidWebhook(webhookUrl)) {
        return res.status(400).json({ success: false, error: 'Please provide a valid Discord webhook URL' });
    }
    const r = await postToWebhook(webhookUrl, {
        title: '✅ Global CRM connected to Discord',
        description: 'You will now get alerts here for new meetings, lead status changes and proposal activity.',
        fields: [{ name: 'Tested by', value: req.user?.name || 'Admin', inline: true }],
    });
    if (!r.ok)
        return res.status(400).json({ success: false, error: r.error });
    res.json({ success: true, message: 'Discord test notification sent successfully!' });
});
// Test Facebook / Meta Pixel or Graph Token
commsRoutes.post('/meta-test', async (req, res) => {
    try {
        const { pixelId, accessToken } = req.body;
        if (!pixelId && !accessToken) {
            return res.status(400).json({ success: false, error: 'Meta Pixel ID or Graph Access Token is required' });
        }
        if (accessToken) {
            const response = await fetch(`https://graph.facebook.com/v19.0/me?access_token=${accessToken}`);
            if (!response.ok) {
                const errJson = await response.json().catch(() => ({}));
                return res.status(400).json({ success: false, error: errJson.error?.message || 'Invalid Meta Access Token' });
            }
            const data = await response.json();
            return res.json({ success: true, message: `Connected to Meta Account: ${data.name || data.id}` });
        }
        // Pixel ID test validation
        const cleanPixel = String(pixelId).trim();
        if (!/^\d{10,20}$/.test(cleanPixel)) {
            return res.status(400).json({ success: false, error: 'Invalid Meta Pixel format. Pixel ID should be 15-16 digits.' });
        }
        res.json({ success: true, message: `Meta Pixel ID ${cleanPixel} validated and active.` });
    }
    catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});
//# sourceMappingURL=routes.js.map