import { Router } from 'express';
import { createHealthController } from '../controllers/healthController.js';

export function createHealthRouter(dependencies = {}) {
  const router = Router();
  const getHealth = createHealthController(dependencies);

  router.get('/', getHealth);

  return router;
}
