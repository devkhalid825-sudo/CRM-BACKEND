import { Request, Response } from 'express';
export declare class UsersController {
    listUsers(req: Request, res: Response): Promise<void>;
    createUser(req: Request, res: Response): Promise<void>;
    /** Never let the last active admin be demoted, deactivated or removed (nobody could manage the CRM). */
    private guardAdminChange;
    updateUser(req: Request, res: Response): Promise<void>;
    deleteUser(req: Request, res: Response): Promise<void>;
}
export declare const usersController: UsersController;
//# sourceMappingURL=controller.d.ts.map