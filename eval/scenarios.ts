/**
 * Synthetic eval scenarios. Each one becomes a small git repo with a dated
 * history, a Sentry-style error, and a known root cause / culprit commit.
 *
 * These are a seed set to exercise the pipeline end to end. Real errors with
 * known causes (from your own apps, or OSS issues with linked fixes) are
 * what the MVP gate should be measured on — add them under eval/cases/.
 */

export interface Step {
  message: string;
  daysBeforeError: number;
  author?: string;
  files: Record<string, string>;
  /** culprit: introduced the bug. previousDeploy: last good deploy. */
  tag?: "culprit" | "previousDeploy";
}

export interface StackEntry {
  file: string;
  /** Text on the line that executed, used to find the line number. */
  marker: string;
  function: string;
  inApp?: boolean;
}

export interface Scenario {
  name: string;
  description: string;
  steps: Step[];
  error: { type: string; value: string };
  /** Oldest call first, like Sentry. The last entry is where it threw. */
  stack: StackEntry[];
  /** Path prefix the runtime reports (e.g. "/app/"), to exercise path matching. */
  pathPrefix: string;
  /** Whether deploy tracking knows the previous deploy. */
  deployTracking: boolean;
  expected: {
    crashFile: string;
    rootCause: string;
    /** Acceptable suspect answers: "culprit" = the tagged step, null = no commit. */
    acceptableSuspects: Array<"culprit" | null>;
  };
}

const pad = (name: string, n: number) =>
  Array.from({ length: n }, (_, i) => `// ${name} helper ${i + 1}: unrelated code`).join("\n");

const routes = (call: string) => `import { Router } from "express";
${call.includes("getDisplayName") ? 'import { getDisplayName } from "../users/service";' : ""}

export const router = Router();

${pad("routes", 12)}

router.get("/users/:id/name", async (req, res) => {
  const name = await ${call};
  res.json({ name });
});
`;

export const SCENARIOS: Scenario[] = [
  {
    name: "cache-miss-null",
    description: "A cache refactor dropped the not-found guard.",
    pathPrefix: "/app/",
    deployTracking: true,
    steps: [
      {
        message: "Initial users module",
        daysBeforeError: 60,
        files: {
          "src/users/repository.ts": `import { db } from "../db";

export interface User {
  id: string;
  profile: { name: string; email: string };
}

export async function findUserById(id: string): Promise<User | undefined> {
  const rows = await db.query("SELECT * FROM users WHERE id = $1", [id]);
  return rows[0];
}
`,
          "src/users/service.ts": `import { findUserById } from "./repository";

${pad("service", 20)}

export async function getDisplayName(id: string): Promise<string> {
  const user = await findUserById(id);
  if (!user) {
    return "Unknown user";
  }
  return user.profile.name;
}
`,
          "src/api/routes.ts": routes("getDisplayName(req.params.id)"),
          "README.md": "# app\n",
        },
      },
      {
        message: "Release 1.4",
        daysBeforeError: 10,
        files: { "CHANGELOG.md": "## 1.4\n" },
        tag: "previousDeploy",
      },
      {
        message: "Cache user lookups in getDisplayName",
        daysBeforeError: 5,
        author: "Priya <priya@example.com>",
        tag: "culprit",
        files: {
          "src/users/service.ts": `import { findUserById, type User } from "./repository";
import { cache } from "../cache";

${pad("service", 20)}

export async function getDisplayName(id: string): Promise<string> {
  const cached = cache.get<User>(\`user:\${id}\`);
  const user = cached ?? (await findUserById(id));
  cache.set(\`user:\${id}\`, user);
  return user.profile.name;
}
`,
        },
      },
      {
        message: "Add request logging",
        daysBeforeError: 3,
        files: {
          "src/api/routes.ts": `import { logger } from "../logger";\n${routes("getDisplayName(req.params.id)")}`,
        },
      },
      { message: "Update README", daysBeforeError: 2, files: { "README.md": "# app\n\nUsers API.\n" } },
    ],
    error: { type: "TypeError", value: "Cannot read properties of undefined (reading 'profile')" },
    stack: [
      { file: "src/api/routes.ts", marker: "const name = await getDisplayName", function: "<anonymous>" },
      { file: "src/users/service.ts", marker: "return user.profile.name;", function: "getDisplayName" },
    ],
    expected: {
      crashFile: "src/users/service.ts",
      rootCause:
        "The caching change removed the `if (!user)` guard. When the user id does not exist, findUserById returns undefined (and undefined is cached), so user.profile throws.",
      acceptableSuspects: ["culprit"],
    },
  },

  {
    name: "renamed-response-field",
    description: "A payments client renamed `total` to `amount`; the caller in another file still reads `total`.",
    pathPrefix: "/srv/app/",
    deployTracking: true,
    steps: [
      {
        message: "Checkout flow",
        daysBeforeError: 45,
        files: {
          "src/payments/client.js": `const http = require("../http");

${pad("payments", 10)}

async function createCharge(orderId, cents) {
  const res = await http.post("/charges", { orderId, amount: cents });
  return { id: res.id, total: res.amount / 100, currency: res.currency };
}

module.exports = { createCharge };
`,
          "src/orders/checkout.js": `const { createCharge } = require("../payments/client");
const { sendEmail } = require("../email");

${pad("checkout", 15)}

async function checkout(order) {
  const charge = await createCharge(order.id, order.totalCents);
  const receipt = \`Charged \${charge.total.toFixed(2)} \${charge.currency}\`;
  await sendEmail(order.email, "Your order", receipt);
  return { chargeId: charge.id, receipt };
}

module.exports = { checkout };
`,
          "src/api/checkout-route.js": `const { checkout } = require("../orders/checkout");

module.exports = async function handler(req, res) {
  const result = await checkout(req.body.order);
  res.json(result);
};
`,
        },
      },
      { message: "Deploy", daysBeforeError: 8, files: { "VERSION": "2.0.0\n" }, tag: "previousDeploy" },
      {
        message: "Align ChargeResult with payments API naming",
        daysBeforeError: 4,
        author: "Sam <sam@example.com>",
        tag: "culprit",
        files: {
          "src/payments/client.js": `const http = require("../http");

${pad("payments", 10)}

async function createCharge(orderId, cents) {
  const res = await http.post("/charges", { orderId, amount: cents });
  return { id: res.id, amount: res.amount / 100, currency: res.currency };
}

module.exports = { createCharge };
`,
        },
      },
      {
        message: "Friendlier order email subject",
        daysBeforeError: 2,
        author: "Lee <lee@example.com>",
        files: {
          "src/orders/checkout.js": `const { createCharge } = require("../payments/client");
const { sendEmail } = require("../email");

${pad("checkout", 15)}

async function checkout(order) {
  const charge = await createCharge(order.id, order.totalCents);
  const receipt = \`Charged \${charge.total.toFixed(2)} \${charge.currency}\`;
  await sendEmail(order.email, "Thanks for your order!", receipt);
  return { chargeId: charge.id, receipt };
}

module.exports = { checkout };
`,
        },
      },
    ],
    error: { type: "TypeError", value: "Cannot read properties of undefined (reading 'toFixed')" },
    stack: [
      { file: "src/api/checkout-route.js", marker: "const result = await checkout", function: "handler" },
      { file: "src/orders/checkout.js", marker: "charge.total.toFixed(2)", function: "checkout" },
    ],
    expected: {
      crashFile: "src/orders/checkout.js",
      rootCause:
        "createCharge in src/payments/client.js now returns `amount` instead of `total`, but checkout.js still reads charge.total, which is undefined.",
      acceptableSuspects: ["culprit"],
    },
  },

  {
    name: "off-by-one",
    description: "Reading items[items.length] instead of the last element.",
    pathPrefix: "webpack:///./",
    deployTracking: true,
    steps: [
      {
        message: "Cart summary",
        daysBeforeError: 30,
        files: {
          "src/cart/summary.ts": `export interface Item { sku: string; qty: number }

${pad("summary", 18)}

export function summarize(items: Item[]): string {
  const count = items.reduce((n, i) => n + i.qty, 0);
  return \`\${count} items\`;
}
`,
        },
      },
      { message: "Deploy 3.1", daysBeforeError: 7, files: { "VERSION": "3.1\n" }, tag: "previousDeploy" },
      {
        message: "Show the most recently added item in the cart summary",
        daysBeforeError: 3,
        tag: "culprit",
        files: {
          "src/cart/summary.ts": `export interface Item { sku: string; qty: number }

${pad("summary", 18)}

export function summarize(items: Item[]): string {
  const count = items.reduce((n, i) => n + i.qty, 0);
  const last = items[items.length];
  return \`\${count} items, last added: \${last.sku}\`;
}
`,
        },
      },
    ],
    error: { type: "TypeError", value: "Cannot read properties of undefined (reading 'sku')" },
    stack: [{ file: "src/cart/summary.ts", marker: "last added: ${last.sku}", function: "summarize" }],
    expected: {
      crashFile: "src/cart/summary.ts",
      rootCause: "items[items.length] is one past the end of the array and always undefined; it should be items[items.length - 1] (and handle an empty cart).",
      acceptableSuspects: ["culprit"],
    },
  },

  {
    name: "missing-await",
    description: "Parallelizing two loads dropped the await, so settings is a Promise.",
    pathPrefix: "/app/",
    deployTracking: false,
    steps: [
      {
        message: "Theme from user settings",
        daysBeforeError: 40,
        files: {
          "src/settings/load.ts": `export async function loadSettings(userId: string) {
  const res = await fetch(\`/api/settings/\${userId}\`);
  return res.json() as Promise<{ theme: string }>;
}

export async function loadFlags(userId: string) {
  const res = await fetch(\`/api/flags/\${userId}\`);
  return res.json() as Promise<{ beta: boolean }>;
}
`,
          "src/ui/theme.ts": `import { loadSettings } from "../settings/load";

${pad("theme", 14)}

export async function themeFor(userId: string) {
  const settings = await loadSettings(userId);
  return { theme: settings.theme.toUpperCase() };
}
`,
        },
      },
      {
        message: "Load settings and flags in parallel",
        daysBeforeError: 6,
        author: "Jo <jo@example.com>",
        tag: "culprit",
        files: {
          "src/ui/theme.ts": `import { loadFlags, loadSettings } from "../settings/load";

${pad("theme", 14)}

export async function themeFor(userId: string) {
  const [settings, flags]: any[] = [loadSettings(userId), loadFlags(userId)];
  return { theme: settings.theme.toUpperCase(), beta: flags.beta };
}
`,
        },
      },
      { message: "Bump dependencies", daysBeforeError: 1, files: { "package.json": '{"name":"app"}\n' } },
    ],
    error: { type: "TypeError", value: "Cannot read properties of undefined (reading 'toUpperCase')" },
    stack: [{ file: "src/ui/theme.ts", marker: "settings.theme.toUpperCase()", function: "themeFor" }],
    expected: {
      crashFile: "src/ui/theme.ts",
      rootCause:
        "The parallel-load change builds an array of promises without awaiting them (no Promise.all), so settings is a Promise and settings.theme is undefined.",
      acceptableSuspects: ["culprit"],
    },
  },

  {
    name: "env-var-renamed",
    description: "Config switched to a new env var name that the deploy doesn't set.",
    pathPrefix: "/var/task/",
    deployTracking: true,
    steps: [
      {
        message: "Stripe billing",
        daysBeforeError: 50,
        files: {
          "src/config.js": `module.exports = {
  port: Number(process.env.PORT || 3000),
  stripeKey: process.env.STRIPE_KEY,
  sentryDsn: process.env.SENTRY_DSN,
};
`,
          "src/billing/stripe.js": `const config = require("../config");

${pad("stripe", 12)}

function stripeClient() {
  if (!config.stripeKey.startsWith("sk_")) {
    throw new Error("Invalid Stripe key");
  }
  return createClient(config.stripeKey);
}

module.exports = { stripeClient };
`,
          "src/billing/invoice.js": `const { stripeClient } = require("./stripe");

async function sendInvoice(customerId) {
  const stripe = stripeClient();
  return stripe.invoices.create({ customer: customerId });
}

module.exports = { sendInvoice };
`,
        },
      },
      { message: "Deploy", daysBeforeError: 9, files: { "VERSION": "5\n" }, tag: "previousDeploy" },
      {
        message: "Use STRIPE_SECRET_KEY per new secrets naming",
        daysBeforeError: 4,
        author: "Ops Bot <ops@example.com>",
        tag: "culprit",
        files: {
          "src/config.js": `module.exports = {
  port: Number(process.env.PORT || 3000),
  stripeKey: process.env.STRIPE_SECRET_KEY,
  sentryDsn: process.env.SENTRY_DSN,
};
`,
        },
      },
      {
        message: "Log Stripe client creation",
        daysBeforeError: 2,
        files: {
          "src/billing/stripe.js": `const config = require("../config");
const log = require("../log");

${pad("stripe", 12)}

function stripeClient() {
  if (!config.stripeKey.startsWith("sk_")) {
    throw new Error("Invalid Stripe key");
  }
  log.info("creating stripe client");
  return createClient(config.stripeKey);
}

module.exports = { stripeClient };
`,
        },
      },
    ],
    error: { type: "TypeError", value: "Cannot read properties of undefined (reading 'startsWith')" },
    stack: [
      { file: "src/billing/invoice.js", marker: "const stripe = stripeClient();", function: "sendInvoice" },
      { file: "src/billing/stripe.js", marker: 'config.stripeKey.startsWith("sk_")', function: "stripeClient" },
    ],
    expected: {
      crashFile: "src/billing/stripe.js",
      rootCause:
        "src/config.js now reads process.env.STRIPE_SECRET_KEY instead of STRIPE_KEY; the environment does not set the new name, so config.stripeKey is undefined.",
      acceptableSuspects: ["culprit"],
    },
  },

  {
    name: "old-bug-no-recent-culprit",
    description: "A months-old bug surfaces on legacy data; recent commits are innocent.",
    pathPrefix: "/app/",
    deployTracking: false,
    steps: [
      {
        message: "CSV export of reports",
        daysBeforeError: 90,
        tag: "culprit",
        files: {
          "src/reports/export.ts": `export interface Row { id: string; title: string; tags: string[] | null }

${pad("export", 25)}

export function toCsvLine(row: Row): string {
  return [row.id, row.title, row.tags.join("|")].join(",");
}

${pad("export-tail", 20)}
`,
        },
      },
      {
        message: "Add optional CSV header",
        daysBeforeError: 5,
        author: "Kim <kim@example.com>",
        files: {
          "src/reports/export.ts": `export interface Row { id: string; title: string; tags: string[] | null }

${pad("export", 25)}

export function toCsvLine(row: Row): string {
  return [row.id, row.title, row.tags.join("|")].join(",");
}

${pad("export-tail", 20)}

export function csvHeader(includeTags = true): string {
  return includeTags ? "id,title,tags" : "id,title";
}
`,
        },
      },
      { message: "Bump dependencies", daysBeforeError: 2, files: { "package.json": '{"name":"reports"}\n' } },
    ],
    error: { type: "TypeError", value: "Cannot read properties of null (reading 'join')" },
    stack: [{ file: "src/reports/export.ts", marker: 'row.tags.join("|")', function: "toCsvLine" }],
    expected: {
      crashFile: "src/reports/export.ts",
      rootCause:
        "Row.tags can be null (legacy rows), and toCsvLine calls row.tags.join without a null check. The bug has existed since the export was written; recent commits did not cause it.",
      acceptableSuspects: ["culprit", null],
    },
  },
];
