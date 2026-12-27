import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const currentDir = dirname(fileURLToPath(import.meta.url));
const defaultEnvPath = resolve(currentDir, '../../.env');

const jwtSecretSchema = z
  .string({ error: 'JWT_SECRET is required' })
  .trim()
  .min(16, 'JWT_SECRET must be at least 16 characters');

const jwtExpiresInSchema = z
  .string()
  .trim()
  .min(1, 'JWT_EXPIRES_IN is required')
  .default('24h');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce
    .number({ invalid_type_error: 'PORT must be a valid number' })
    .int('PORT must be an integer')
    .min(1, 'PORT must be between 1 and 65535')
    .max(65535, 'PORT must be between 1 and 65535')
    .default(4000),
  INSTANCE_ID: z.string().trim().min(1, 'INSTANCE_ID is required').default('instance-1'),
  MONGO_URI: z
    .string({ required_error: 'MONGO_URI is required' })
    .trim()
    .min(1, 'MONGO_URI is required')
    .refine(
      (val) => val.startsWith('mongodb://') || val.startsWith('mongodb+srv://'),
      'MONGO_URI must start with mongodb:// or mongodb+srv://',
    ),
  REDIS_URL: z
    .string({ required_error: 'REDIS_URL is required' })
    .trim()
    .min(1, 'REDIS_URL is required')
    .refine(
      (val) => val.startsWith('redis://') || val.startsWith('rediss://'),
      'REDIS_URL must start with redis:// or rediss://',
    ),
  JWT_SECRET: jwtSecretSchema,
  JWT_EXPIRES_IN: jwtExpiresInSchema,
});

export function validateEnv(rawEnv = process.env) {
  const result = envSchema.safeParse(rawEnv);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return Object.freeze({
    nodeEnv: result.data.NODE_ENV,
    port: result.data.PORT,
    instanceId: result.data.INSTANCE_ID,
    mongoUri: result.data.MONGO_URI,
    redisUrl: result.data.REDIS_URL,
    jwtSecret: result.data.JWT_SECRET,
    jwtExpiresIn: result.data.JWT_EXPIRES_IN,
  });
}

export function getJwtConfig(rawEnv = process.env) {
  const parsed = z
    .object({
      JWT_SECRET: jwtSecretSchema,
      JWT_EXPIRES_IN: jwtExpiresInSchema,
    })
    .safeParse(rawEnv);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid JWT configuration: ${details}`);
  }

  return Object.freeze({
    jwtSecret: parsed.data.JWT_SECRET,
    jwtExpiresIn: parsed.data.JWT_EXPIRES_IN,
  });
}

function createBooleanEnvSchema(defaultValue, errorMessage) {
  return z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return defaultValue;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    return val;
  }, z.boolean({ error: errorMessage }));
}

const booleanFromEnvSchema = createBooleanEnvSchema(
  false,
  'SIMULATOR_ENABLED must be true or false',
);

const aiWorkerEnabledSchema = createBooleanEnvSchema(
  true,
  'AI_WORKER_ENABLED must be true or false',
);

function createOptionalObjectIdSchema(errorMessage) {
  return z.preprocess((val) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    return typeof val === 'string' ? val.trim() : val;
  }, z.string().regex(/^[a-fA-F0-9]{24}$/, errorMessage).nullable());
}

const optionalMatchIdSchema = createOptionalObjectIdSchema(
  'SIMULATOR_MATCH_ID must be a valid 24-character ObjectId',
);

const aiWorkerMatchIdSchema = createOptionalObjectIdSchema(
  'AI_WORKER_MATCH_ID must be a valid 24-character ObjectId',
);

const aiWorkerJobTypesSchema = z.preprocess((val) => {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) {
    return val.length === 0 ? null : val.map((item) => String(item).trim());
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    return trimmed.split(',').map((part) => part.trim());
  }
  return val;
}, z.array(z.enum(['commentary', 'innings_summary'], { error: 'AI_WORKER_JOB_TYPES must contain only commentary or innings_summary' })).min(1, 'AI_WORKER_JOB_TYPES must not be empty').transform((items) => [...new Set(items)]).nullable());

function createOptionalPositiveIntSchema(errorMessage) {
  return z.preprocess((val) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    if (typeof val === 'string') return Number(val.trim());
    return val;
  }, z.number({ invalid_type_error: errorMessage }).int(errorMessage).min(1, errorMessage).nullable());
}

const aiWorkerCycleNumberSchema = createOptionalPositiveIntSchema(
  'AI_WORKER_CYCLE_NUMBER must be a positive integer',
);

const aiWorkerMaxJobsSchema = createOptionalPositiveIntSchema(
  'AI_WORKER_MAX_JOBS_PER_RUN must be a positive integer',
);

const simulatorConfigSchema = z
  .object({
    SIMULATOR_ENABLED: booleanFromEnvSchema.default(false),
    SIMULATOR_MATCH_ID: optionalMatchIdSchema.default(null),
    SIMULATOR_DELIVERY_INTERVAL_MS: z.coerce
      .number({ invalid_type_error: 'SIMULATOR_DELIVERY_INTERVAL_MS must be a number' })
      .int('SIMULATOR_DELIVERY_INTERVAL_MS must be an integer')
      .min(10, 'SIMULATOR_DELIVERY_INTERVAL_MS must be at least 10ms')
      .max(3000, 'SIMULATOR_DELIVERY_INTERVAL_MS must be at most 3000ms')
      .default(2500),
    SIMULATOR_LEASE_DURATION_MS: z.coerce
      .number({ invalid_type_error: 'SIMULATOR_LEASE_DURATION_MS must be a number' })
      .int('SIMULATOR_LEASE_DURATION_MS must be an integer')
      .min(100, 'SIMULATOR_LEASE_DURATION_MS must be at least 100ms')
      .default(10000),
    SIMULATOR_RENEW_INTERVAL_MS: z.coerce
      .number({ invalid_type_error: 'SIMULATOR_RENEW_INTERVAL_MS must be a number' })
      .int('SIMULATOR_RENEW_INTERVAL_MS must be an integer')
      .min(50, 'SIMULATOR_RENEW_INTERVAL_MS must be at least 50ms')
      .default(3000),
  })
  .superRefine((data, ctx) => {
    if (data.SIMULATOR_RENEW_INTERVAL_MS >= data.SIMULATOR_LEASE_DURATION_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SIMULATOR_RENEW_INTERVAL_MS'],
        message:
          'SIMULATOR_RENEW_INTERVAL_MS must be shorter than SIMULATOR_LEASE_DURATION_MS',
      });
    }
  });

export function getSimulatorConfig(rawEnv = process.env) {
  const parsed = simulatorConfigSchema.safeParse(rawEnv);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'simulator'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid simulator configuration: ${details}`);
  }

  return Object.freeze({
    enabled: parsed.data.SIMULATOR_ENABLED,
    matchId: parsed.data.SIMULATOR_MATCH_ID,
    deliveryIntervalMs: parsed.data.SIMULATOR_DELIVERY_INTERVAL_MS,
    leaseDurationMs: parsed.data.SIMULATOR_LEASE_DURATION_MS,
    renewIntervalMs: parsed.data.SIMULATOR_RENEW_INTERVAL_MS,
  });
}

const moderationQuotaFallbackSchema = createBooleanEnvSchema(
  false,
  'MODERATION_QUOTA_FALLBACK_ENABLED must be true or false',
);

const moderationConfigSchema = z
  .object({
    MODERATION_PROVIDER: z.enum(['openai', 'gemini', 'local', 'disabled']).default('openai'),
    OPENAI_API_KEY: z.string().trim().optional().default(''),
    GEMINI_API_KEY: z.string().trim().optional().default(''),
    MODERATION_MODEL: z.string().trim().min(1).optional(),
    MODERATION_TIMEOUT_MS: z.coerce
      .number({ invalid_type_error: 'MODERATION_TIMEOUT_MS must be a number' })
      .int('MODERATION_TIMEOUT_MS must be an integer')
      .min(100, 'MODERATION_TIMEOUT_MS must be at least 100ms')
      .max(30000, 'MODERATION_TIMEOUT_MS must be at most 30000ms')
      .default(3000),
    MODERATION_QUOTA_FALLBACK_ENABLED: moderationQuotaFallbackSchema.default(false),
  })
  .superRefine((data, ctx) => {
    if (data.MODERATION_PROVIDER === 'openai' && !data.OPENAI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPENAI_API_KEY'],
        message: 'OPENAI_API_KEY is required when MODERATION_PROVIDER is openai',
      });
    }
    if (data.MODERATION_PROVIDER === 'gemini' && !data.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when MODERATION_PROVIDER is gemini',
      });
    }
  });

export function getModerationConfig(rawEnv = process.env) {
  const parsed = moderationConfigSchema.safeParse(rawEnv);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'moderation'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid moderation configuration: ${details}`);
  }

  const defaultModel =
    parsed.data.MODERATION_PROVIDER === 'gemini'
      ? 'gemini-3.5-flash-lite'
      : 'omni-moderation-latest';

  return Object.freeze({
    provider: parsed.data.MODERATION_PROVIDER,
    openaiApiKey: parsed.data.OPENAI_API_KEY || null,
    geminiApiKey: parsed.data.GEMINI_API_KEY || null,
    model: parsed.data.MODERATION_MODEL || defaultModel,
    timeoutMs: parsed.data.MODERATION_TIMEOUT_MS,
    quotaFallbackEnabled: parsed.data.MODERATION_QUOTA_FALLBACK_ENABLED,
  });
}

const aiConfigSchema = z
  .object({
    AI_PROVIDER: z.enum(['openai', 'gemini', 'disabled']).default('openai'),
    OPENAI_API_KEY: z.string().trim().optional().default(''),
    GEMINI_API_KEY: z.string().trim().optional().default(''),
    AI_MODEL: z.string().trim().min(1).default('gpt-4o-mini'),
    AI_TIMEOUT_MS: z.coerce
      .number({ invalid_type_error: 'AI_TIMEOUT_MS must be a number' })
      .int('AI_TIMEOUT_MS must be an integer')
      .min(100, 'AI_TIMEOUT_MS must be at least 100ms')
      .max(30000, 'AI_TIMEOUT_MS must be at most 30000ms')
      .default(5000),
    AI_MAX_CONCURRENCY: z.coerce
      .number({ invalid_type_error: 'AI_MAX_CONCURRENCY must be a number' })
      .int('AI_MAX_CONCURRENCY must be an integer')
      .min(1, 'AI_MAX_CONCURRENCY must be at least 1')
      .max(20, 'AI_MAX_CONCURRENCY must be at most 20')
      .default(3),
    AI_MAX_JOB_ATTEMPTS: z.coerce
      .number({ invalid_type_error: 'AI_MAX_JOB_ATTEMPTS must be a number' })
      .int('AI_MAX_JOB_ATTEMPTS must be an integer')
      .min(1, 'AI_MAX_JOB_ATTEMPTS must be at least 1')
      .max(10, 'AI_MAX_JOB_ATTEMPTS must be at most 10')
      .default(4),
    AI_MAX_RPM: z.coerce
      .number({ invalid_type_error: 'AI_MAX_RPM must be a number' })
      .int('AI_MAX_RPM must be an integer')
      .min(0, 'AI_MAX_RPM must be at least 0')
      .max(1000, 'AI_MAX_RPM must be at most 1000')
      .optional(),
    AI_WORKER_ENABLED: aiWorkerEnabledSchema.default(true),
    AI_WORKER_JOB_TYPES: aiWorkerJobTypesSchema.default(null),
    AI_WORKER_MATCH_ID: aiWorkerMatchIdSchema.default(null),
    AI_WORKER_CYCLE_NUMBER: aiWorkerCycleNumberSchema.default(null),
    AI_WORKER_MAX_JOBS_PER_RUN: aiWorkerMaxJobsSchema.default(null),
    AI_COMMENTARY_MODE: z.enum(['selective', 'all']).default('selective'),
  })
  .superRefine((data, ctx) => {
    if (data.AI_PROVIDER === 'openai' && !data.OPENAI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPENAI_API_KEY'],
        message: 'OPENAI_API_KEY is required when AI_PROVIDER is openai',
      });
    }
    if (data.AI_PROVIDER === 'gemini' && !data.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when AI_PROVIDER is gemini',
      });
    }
  });

export function getAIConfig(rawEnv = process.env) {
  const parsed = aiConfigSchema.safeParse(rawEnv);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'ai'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid AI configuration: ${details}`);
  }

  const defaultRpm =
    parsed.data.AI_PROVIDER === 'gemini' && rawEnv.NODE_ENV !== 'test' ? 12 : 0;

  return Object.freeze({
    provider: parsed.data.AI_PROVIDER,
    openaiApiKey: parsed.data.OPENAI_API_KEY || null,
    geminiApiKey: parsed.data.GEMINI_API_KEY || null,
    model: parsed.data.AI_MODEL,
    timeoutMs: parsed.data.AI_TIMEOUT_MS,
    maxConcurrency: parsed.data.AI_MAX_CONCURRENCY,
    maxJobAttempts: parsed.data.AI_MAX_JOB_ATTEMPTS,
    maxRpm: parsed.data.AI_MAX_RPM ?? defaultRpm,
    workerEnabled: parsed.data.AI_WORKER_ENABLED,
    workerJobTypes: parsed.data.AI_WORKER_JOB_TYPES,
    workerMatchId: parsed.data.AI_WORKER_MATCH_ID,
    workerCycleNumber: parsed.data.AI_WORKER_CYCLE_NUMBER,
    workerMaxJobsPerRun: parsed.data.AI_WORKER_MAX_JOBS_PER_RUN,
    commentaryMode: parsed.data.AI_COMMENTARY_MODE,
  });
}

export function loadEnv(options = {}) {
  const { envPath = defaultEnvPath, skipDotenv = false } = options;

  if (!skipDotenv) {
    dotenv.config({ path: envPath });
  }

  const env = validateEnv(process.env);
  getSimulatorConfig(process.env);
  getModerationConfig(process.env);
  getAIConfig(process.env);
  return env;
}

export function redactUri(uri) {
  if (!uri) return '';
  return uri.replace(/(\/\/)([^/@]+)(@)/, '$1***:***$3');
}
