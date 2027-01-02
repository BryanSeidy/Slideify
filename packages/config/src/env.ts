import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DIRECT_URL: z.string().optional(),

  REDIS_HOST: z.string().default('127.0.0.1'),
  REDIS_PORT: z.string().default('6379'),
  REDIS_PASSWORD: z.string().optional(),

  // M006 D-09 : le mode IA est explicite. Le MVP n'a que le mock.
  AI_PROVIDER: z.enum(['mock', 'openrouter']).default('mock'),

  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_MODEL: z.string().default('openai/gpt-4o-mini'),
  OPENROUTER_SITE_URL: z.string().optional(),
  OPENROUTER_SITE_NAME: z.string().default('Slideify'),

  AUTH_SECRET: z
    .string()
    .min(32, 'AUTH_SECRET doit contenir au moins 32 caractères'),

  // M008 — stockage privé. `local` = dev/tests ; `supabase` = bucket privé.
  // Un fournisseur explicitement sélectionné mais incomplet doit faire échouer
  // le démarrage : aucun repli silencieux vers le disque local.
  STORAGE_PROVIDER: z.enum(['local', 'supabase']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./outputs'),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  SUPABASE_STORAGE_BUCKET: z.string().default('slideify-outputs'),
  STORAGE_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
  // D-20 : rétention proposée de 90 jours, configurable (décision owner O-7).
  FILE_RETENTION_DAYS: z.coerce.number().int().positive().default(90),

  PAYMENT_PROVIDER: z.string().default('stripe'),
  PAYMENT_SECRET_KEY: z.string().optional(),
  PAYMENT_WEBHOOK_SECRET: z.string().optional(),

  NEXT_PUBLIC_APP_URL: z.string().default('http://localhost:3000'),
  API_PREFIX: z.string().default('/api'),

  SLIDEIFY_CREDITS_FREE: z.string().default('3'),
});

const envSchemaWithStorageGuard = envSchema.superRefine((env, ctx) => {
  if (env.STORAGE_PROVIDER === 'supabase') {
    if (!env.SUPABASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SUPABASE_URL'],
        message: 'SUPABASE_URL is required when STORAGE_PROVIDER=supabase',
      });
    }
    if (!env.SUPABASE_SERVICE_ROLE_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SUPABASE_SERVICE_ROLE_KEY'],
        message: 'SUPABASE_SERVICE_ROLE_KEY is required when STORAGE_PROVIDER=supabase',
      });
    }
  }
});

export type Env = z.infer<typeof envSchemaWithStorageGuard>;

let cachedEnv: Env | null = null;

export function getEnv(): Env {
  if (cachedEnv) return cachedEnv;
  cachedEnv = envSchemaWithStorageGuard.parse(process.env);
  return cachedEnv;
}

export default getEnv;