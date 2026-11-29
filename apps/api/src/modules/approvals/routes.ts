import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import {
  listApprovalsQuerySchema,
  type ApprovalItem,
  type ApprovalSettingsResponse,
  type ListApprovalsQuery,
  type PaginatedResponse,
} from '@forgeflow/shared-types';
import { validate } from '../../middleware/validate.js';
import { LOCAL_ADMIN_CLERK_ID } from '../../middleware/auth.js';
import { getApprovalSettings, listApprovals } from './service.js';

/** Mounted at /api/approvals */
export function createApprovalsRouter(): Router {
  const router = Router();

  // GET /api/approvals?status=pending|approved|rejected|cancelled
  router.get(
    '/',
    validate(listApprovalsQuerySchema, 'query'),
    async (req: Request, res: Response<PaginatedResponse<ApprovalItem>>, next: NextFunction) => {
      try {
        res.json(await listApprovals(req.query as unknown as ListApprovalsQuery));
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/approvals/settings
  router.get('/settings', (req: Request, res: Response<ApprovalSettingsResponse>) => {
    res.json(getApprovalSettings(req.auth?.clerkId === LOCAL_ADMIN_CLERK_ID));
  });

  return router;
}
