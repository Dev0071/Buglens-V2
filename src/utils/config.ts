import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const optionalString = z
  .string()
  .optional()
  .transform((val) => (val && val.trim() !== "" ? val.trim() : undefined));

const envSchema = z.object({
  // Application
  NODE_ENV: z
    .enum(["development", "staging", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  // Public URL of this Buglens install, used for links in Slack messages.
  PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  // Protects the web UI, the API and the deploy-tracking endpoint.
  BUGLENS_ADMIN_TOKEN: z.string().min(16),

  // Storage
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().default(10),
  DATABASE_SSL: z
    .enum(["true", "false"])
    .default("false")
    .transform((val) => val === "true"),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  REDIS_HOST: optionalString,
  REDIS_PORT: z.coerce.number().optional(),
  REDIS_PASSWORD: optionalString,
  REDIS_TLS: z.coerce.boolean().default(false),
  REDIS_MAX_RETRIES: z.coerce.number().default(3),

  // LLM (bring your own key)
  ANTHROPIC_API_KEY: optionalString,
  BUGLENS_MODEL: z.string().default("claude-opus-5"),
  BUGLENS_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  BUGLENS_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(30).default(8),
  BUGLENS_RCA_TIMEOUT_MS: z.coerce.number().default(120_000),
  // Spend guard: the same Sentry issue is investigated at most once per this
  // many hours, and no more than BUGLENS_MAX_RCAS_PER_HOUR run overall.
  BUGLENS_ISSUE_COOLDOWN_HOURS: z.coerce.number().min(0).default(24),
  BUGLENS_MAX_RCAS_PER_HOUR: z.coerce.number().int().min(1).default(20),

  // Sentry
  SENTRY_WEBHOOK_SECRET: optionalString,
  SENTRY_AUTH_TOKEN: optionalString, // project:releases scope, for source maps
  SENTRY_ORG: optionalString,
  SENTRY_API_BASE_URL: z.string().url().default("https://sentry.io"),
  // Process errors from local/dev environments too (off in production installs).
  ALLOW_DEV_ERRORS: z
    .enum(["true", "false"])
    .default("false")
    .transform((val) => val === "true"),

  // GitHub
  GITHUB_TOKEN: optionalString, // fine-grained PAT with contents:read; optional for public repos
  GITHUB_REPO: optionalString, // default repo, "owner/name"
  // JSON map of Sentry project slug or id -> "owner/name", for multi-repo installs.
  REPO_MAP: z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (!val || val.trim() === "") return {} as Record<string, string>;
      try {
        return z.record(z.string()).parse(JSON.parse(val));
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'REPO_MAP must be JSON like {"my-project":"owner/repo"}',
        });
        return z.NEVER;
      }
    }),
  REPO_CACHE_DIR: z.string().default(".buglens/repos"),

  // Slack
  SLACK_WEBHOOK_URL: optionalString,
});

export type Config = z.infer<typeof envSchema>;

let config: Config;

try {
  config = envSchema.parse(process.env);
} catch (error) {
  if (error instanceof z.ZodError) {
    // eslint-disable-next-line no-console -- Critical startup error before logger is available
    console.error("❌ Invalid environment variables:");
    // eslint-disable-next-line no-console -- Critical startup error before logger is available
    console.error(JSON.stringify(error.format(), null, 2));
    process.exit(1);
  }
  throw error;
}

export { config };
