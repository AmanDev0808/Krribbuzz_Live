import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createHealthRouter } from './routes/healthRoutes.js';
import { createMatchRouter } from './routes/matchRoutes.js';

export function createApp(options = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: '16kb' }));

  app.use('/api/health', createHealthRouter(options.healthDependencies));
  app.use('/api/auth', createAuthRouter(options.authOptions));
  app.use(
    '/api/matches',
    createMatchRouter({
      simulatorService: options.simulatorService,
      getSimulatorService: options.getSimulatorService,
    }),
  );

  if (typeof options.configureExtraRoutes === 'function') {
    options.configureExtraRoutes(app);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
