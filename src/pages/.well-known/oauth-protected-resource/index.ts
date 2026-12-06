import type { APIRoute } from 'astro';
import { protectedResourceMetadata } from '../../../lib/mcp/oauth';

export const GET: APIRoute = ({ url }) => Response.json(protectedResourceMetadata(url.origin));
