import type { APIRoute } from 'astro';
import { authorizationServerMetadata } from '../../lib/mcp/oauth';

export const GET: APIRoute = ({ url }) => Response.json(authorizationServerMetadata(url.origin));
