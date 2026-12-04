import { Request, Response } from 'express';
import { usersService } from './service.js';
import { recordAuditLog } from '../../middleware/audit.js';

export class UsersController {
  async listUsers(req: Request, res: Response): Promise<void> {
    const users = await usersService.listUsers();
    res.json({ success: true, data: users });
  }

  async createUser(req: Request, res: Response): Promise<void> {
    const user = await usersService.createUser(req.body);

    await recordAuditLog(req, 'create_user', `User:${user.id}`, null, {
      name: user.name,
      email: user.email,
      role: user.role,
    });

    res.status(201).json({ success: true, data: user });
  }

  /** Never let the last active admin be demoted, deactivated or removed (nobody could manage the CRM). */
  private async guardAdminChange(req: Request, id: string, change: { role?: string; active?: boolean; remove?: boolean }) {
    const all = await usersService.listUsers();
    const target = all.find((u) => u.id === id);
    if (!target) return null;

    const losesAdmin =
      target.role === 'admin' && (change.remove || change.active === false || (change.role && change.role !== 'admin'));
    if (id === (req as any).user?.id && (change.remove || change.active === false || (change.role && change.role !== target.role))) {
      return 'You cannot change your own role, deactivate or delete your own account.';
    }
    if (losesAdmin && all.filter((u) => u.role === 'admin' && u.active && u.id !== id).length === 0) {
      return 'At least one active administrator must remain.';
    }
    return null;
  }

  async updateUser(req: Request, res: Response): Promise<void> {
    const id = String(req.params.id);
    const blocked = await this.guardAdminChange(req, id, { role: req.body?.role, active: req.body?.active });
    if (blocked) {
      res.status(400).json({ success: false, error: blocked });
      return;
    }
    const before = (await usersService.listUsers()).find((u) => u.id === id);
    const user = await usersService.updateUser(id, req.body);

    await recordAuditLog(req, 'update_user', `User:${id}`, before ? { role: before.role, active: before.active } : null, {
      name: user.name,
      email: user.email,
      role: user.role,
      active: user.active,
    });

    res.json({ success: true, data: user });
  }

  async deleteUser(req: Request, res: Response): Promise<void> {
    const id = String(req.params.id);
    const blocked = await this.guardAdminChange(req, id, { remove: true });
    if (blocked) {
      res.status(400).json({ success: false, error: blocked });
      return;
    }
    await usersService.deleteUser(id);

    await recordAuditLog(req, 'delete_user', `User:${id}`);
    res.json({ success: true, message: 'User soft-deleted successfully' });
  }
}

export const usersController = new UsersController();
