import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { verifySignature } from './whatsapp/signature.js';
import { parseWebhook } from './whatsapp/webhook.js';
import type { AgentService } from './agent/service.js';

export const MAX_WEBHOOK_BYTES = 512 * 1024;

async function readLimited(request: Request, limit: number): Promise<string | undefined> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface AppDependencies {
  verifyToken: string;
  appSecret: string;
  phoneNumberId?: string;
  cronSecret?: string;
  adminToken?: string;
  whatsappStatus?: () => Promise<unknown>;
  agent: () => Promise<AgentService>;
  runInBackground: (task: Promise<unknown>) => void;
}

export function createApp(deps: AppDependencies) {
  const app = new Hono();

  app.get('/', (c) => c.json({ name: 'whatsapp-ai-agent', ok: true }));
  app.get('/health', (c) => c.json({ ok: true }));

  const authorized = (header: string | undefined, secret: string) => {
    const given = Buffer.from(header ?? '');
    const expected = Buffer.from(`Bearer ${secret}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  app.use('/admin/*', async (c, next) => {
    if (!deps.adminToken) return c.text('Admin routes are not configured', 503);
    if (!authorized(c.req.header('authorization'), deps.adminToken)) return c.text('Unauthorized', 401);
    await next();
  });

  app.get('/admin/whatsapp', async (c) => {
    if (!deps.whatsappStatus) return c.text('Not available', 503);
    try {
      return c.json(await deps.whatsappStatus());
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.get('/admin/config', async (c) => c.json((await deps.agent()).businessConfig));

  app.get('/admin/chats/:contact', async (c) => c.json(await (await deps.agent()).inspect(c.req.param('contact'))));

  app.post('/admin/chats/:contact/resume', async (c) => {
    await (await deps.agent()).resume(c.req.param('contact'));
    return c.json({ ok: true });
  });

  app.post('/admin/chats/reset-all', async (c) => c.json({ reset: await (await deps.agent()).resetAll() }));

  app.post('/admin/chats/:contact/reset', async (c) => {
    await (await deps.agent()).reset(c.req.param('contact'));
    return c.json({ ok: true });
  });

  app.get('/cron/follow-ups', async (c) => {
    if (!deps.cronSecret) return c.text('Follow-ups are not configured', 503);
    if (!authorized(c.req.header('authorization'), deps.cronSecret)) return c.text('Unauthorized', 401);
    const sent = await (await deps.agent()).runFollowUps();
    console.info(`Follow-ups sent: ${sent}`);
    return c.json({ sent });
  });

  const same = (given: string | undefined, expected: string) => {
    const a = Buffer.from(given ?? '');
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  app.get('/webhook', (c) => {
    const mode = c.req.query('hub.mode');
    const token = c.req.query('hub.verify_token');
    const challenge = c.req.query('hub.challenge');
    if (mode === 'subscribe' && same(token, deps.verifyToken) && challenge && /^[\w-]{1,200}$/.test(challenge)) {
      return c.text(challenge);
    }
    return c.text('Forbidden', 403);
  });

  app.post('/webhook', async (c) => {
    const declared = Number(c.req.header('content-length') ?? 0);
    if (declared > MAX_WEBHOOK_BYTES) return c.text('Payload too large', 413);
    const raw = await readLimited(c.req.raw, MAX_WEBHOOK_BYTES);
    if (raw === undefined) return c.text('Payload too large', 413);
    if (!verifySignature(raw, c.req.header('x-hub-signature-256'), deps.appSecret)) {
      console.warn('Rejected webhook with an invalid signature');
      return c.text('Invalid signature', 401);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.text('Invalid JSON', 400);
    }

    const events = parseWebhook(payload, deps.phoneNumberId);
    console.info(`Webhook received: ${events.length ? events.map((event) => event.kind).join(', ') : 'no events'}`);
    if (events.length) {
      deps.runInBackground(
        (async () => {
          const agent = await deps.agent();
          await Promise.all(
            events.map((event) =>
              agent.handle(event).catch((error) => console.error(`Failed to handle ${event.kind} ${event.id}`, error)),
            ),
          );
        })(),
      );
    }
    return c.text('OK');
  });

  return app;
}
