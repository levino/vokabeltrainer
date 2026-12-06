import { UserError } from '../db';
import { type ToolContext, tools } from './tools';

/** Minimal stateless MCP server over Streamable HTTP (JSON responses only). */

export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const INSTRUCTIONS = `Vokabeltrainer für Kinder. Eltern pflegen hier Vokabellisten und weisen sie ihren Kindern zu; die Kinder lernen am Tablet (Wort sehen, auf Papier schreiben oder sagen, aufdecken, selbst bewerten).
Typischer Ablauf: overview → create_list → add_vocab (z. B. aus einem Foto der Schulbuchseite) → assign_list.
Nichts erfinden: Wörter nur aus Unterlagen des Menschen übernehmen; bei Unklarheit nachfragen. Löschen nur nach ausdrücklicher Zustimmung (erst Vorschau, dann confirm=true).`;

const result = (id: RpcRequest['id'], r: unknown) => ({ jsonrpc: '2.0', id, result: r });
const error = (id: RpcRequest['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export const handleRpc = async (msg: unknown, ctx: ToolContext): Promise<object | null> => {
  const req = msg as RpcRequest;
  if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string') return error(null, -32600, 'Invalid Request');
  const isNotification = req.id === undefined;
  if (isNotification) return null;

  switch (req.method) {
    case 'initialize': {
      const asked = String(req.params?.protocolVersion ?? '');
      return result(req.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'vokabeltrainer', title: 'Vokabeltrainer', version: '0.1.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return result(req.id, {});
    case 'tools/list':
      return result(req.id, {
        tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations: { title, ...annotations },
        })),
      });
    case 'tools/call': {
      const name = String(req.params?.name ?? '');
      const tool = tools.find((t) => t.name === name);
      if (!tool) return error(req.id, -32602, `Unknown tool: ${name}`);
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const text = await tool.run(args, ctx);
        return result(req.id, { content: [{ type: 'text', text }] });
      } catch (e) {
        if (e instanceof UserError) return result(req.id, { content: [{ type: 'text', text: e.message }], isError: true });
        console.error('tool failed', name, e);
        return result(req.id, { content: [{ type: 'text', text: 'Interner Fehler.' }], isError: true });
      }
    }
    default:
      return error(req.id, -32601, `Method not found: ${req.method}`);
  }
};
