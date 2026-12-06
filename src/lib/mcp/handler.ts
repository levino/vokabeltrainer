import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { familyOf, getUser } from '../db';
import type { JobQueue } from '../tts-queue';
import { isReportAdmin, parseEmailList } from '../reports';
import { type ClassSyncConfig, classSyncConfigFrom, type ClassSyncVars, maybeSyncUserClasses } from '../class-sync';
import type { McpProps } from './provider';
import { INSTRUCTIONS, registerTools, type ToolContext } from './tools';

/** Builds the MCP server for one authenticated parent. */
export const buildServer = (ctx: ToolContext) => {
  const server = new McpServer({ name: 'vokabeltrainer', title: 'Vokabeltrainer', version: '0.2.0' }, { instructions: INSTRUCTIONS });
  registerTools(server, ctx);
  return server;
};

/** Stateless Streamable HTTP: one server and transport per request. */
export const handleMcp = async (
  request: Request,
  db: D1Database,
  userId: string,
  speechQueue: JobQueue | null = null,
  opts: { reportAdminEmails?: string[]; classSync?: ClassSyncConfig | null } = {},
) => {
  const user = await getUser(db, userId);
  const family = user ? await familyOf(db, user.id) : null;
  if (!user || !family) return new Response('Unknown user', { status: 403 });
  const classSync = opts.classSync ?? null;
  await maybeSyncUserClasses(db, user, classSync);
  const reportAdmin = isReportAdmin(user, opts.reportAdminEmails ?? []);
  const server = buildServer({ db, user, family, speechQueue, reportAdmin, classSync, origin: new URL(request.url).origin });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
};

/** The OAuth provider calls this only with a valid access token. */
export const mcpHandler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const props = ctx.props as McpProps | undefined;
    if (!props?.userId) return new Response('Unauthorized', { status: 401 });
    const vars = env as { TTS_QUEUE?: JobQueue; REPORT_ADMIN_EMAILS?: string };
    return handleMcp(request, env.DB, props.userId, vars.TTS_QUEUE ?? null, {
      reportAdminEmails: parseEmailList(vars.REPORT_ADMIN_EMAILS),
      classSync: classSyncConfigFrom(env as unknown as ClassSyncVars),
    });
  },
};
