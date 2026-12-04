import { Request, Response } from 'express';
import { proposalsService } from './service.js';

export class ProposalsController {
  async create(req: Request, res: Response): Promise<void> {
    try {
      const { leadId, title, currency, items, notes, validUntil, autoSend, to } = req.body;
      if (!leadId || !title || !items || !Array.isArray(items)) {
        res.status(400).json({ success: false, error: 'leadId, title, and valid items array are required' });
        return;
      }

      const proposal = await proposalsService.createProposal({
        leadId,
        userId: req.user?.id || 'system',
        title,
        currency,
        items,
        notes,
        validUntil: validUntil ? new Date(validUntil) : undefined,
      });

      let email: any = null;
      if (autoSend) {
        email = await proposalsService
          .sendProposalEmail(proposal.id, req.user?.id || 'system', to)
          .catch((e: any) => ({ error: e.message }));
      }

      res.json({ success: true, data: proposal, email });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async sendEmail(req: Request, res: Response): Promise<void> {
    try {
      const result = await proposalsService.sendProposalEmail(String(req.params.id), req.user?.id || 'system', req.body?.to);
      res.json({ success: true, data: result });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  }

  async autoGenerate(req: Request, res: Response): Promise<void> {
    try {
      const { count, autoSend, leadIds, useAI } = req.body || {};
      const result = await proposalsService.autoGenerateBatch({
        userId: req.user?.id || 'system',
        count: Number(count) || 5,
        autoSend: !!autoSend,
        leadIds: Array.isArray(leadIds) ? leadIds : undefined,
        useAI: !!useAI,
      });
      res.json({ success: true, data: result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async list(req: Request, res: Response): Promise<void> {
    try {
      const leadId = req.query.leadId as string | undefined;
      const proposals = await proposalsService.listProposals({ leadId });
      res.json({ success: true, data: proposals });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async generateDraft(req: Request, res: Response): Promise<void> {
    try {
      const { leadId } = req.body;
      if (!leadId) {
        res.status(400).json({ success: false, error: 'leadId is required' });
        return;
      }

      const draft = await proposalsService.generateAIProposalDraft(leadId);
      res.json({ success: true, data: draft });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async getPublicByToken(req: Request, res: Response): Promise<void> {
    try {
      const token = String(req.params.token);
      const proposal = await proposalsService.getProposalByToken(token);
      if (!proposal) {
        res.status(404).json({ success: false, error: 'Proposal not found or expired' });
        return;
      }

      res.json({ success: true, data: proposal });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async actionPublic(req: Request, res: Response): Promise<void> {
    try {
      const token = String(req.params.token);
      const { action, notes } = req.body;
      if (!action || !['accept', 'reject'].includes(action)) {
        res.status(400).json({ success: false, error: 'Action must be "accept" or "reject"' });
        return;
      }

      const result = await proposalsService.updatePublicProposalAction(token, action, notes);
      res.json({ success: true, data: result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
}

export const proposalsController = new ProposalsController();
