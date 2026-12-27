import type { Request } from 'express';
import { envBool } from '../config/env.js';

export const HTTP_AUTH_SCOPES = {
    TOOLS_READ: 'tools:read',
    TOOLS_WRITE: 'tools:write',
    RESOURCES_READ: 'resources:read',
    TASKS_CANCEL: 'tasks:cancel',
} as const;

export type HttpAuthScope = typeof HTTP_AUTH_SCOPES[keyof typeof HTTP_AUTH_SCOPES];

export const ALL_HTTP_AUTH_SCOPES: readonly HttpAuthScope[] = Object.values(HTTP_AUTH_SCOPES);

export type HttpAuthDecision = {
    authorized: boolean;
    statusCode?: number;
    message?: string;
    scopes?: readonly HttpAuthScope[];
};

export type HttpAuthHook = (req: Request) => HttpAuthDecision | Promise<HttpAuthDecision>;

const HTTP_AUTH_ENABLED_ENV = 'CONTEXT_ENGINE_HTTP_AUTH_ENABLED';
const HTTP_AUTH_TOKENS_ENV = 'CONTEXT_ENGINE_HTTP_AUTH_TOKENS';

const API_WRITE_PATHS = new Set([
    '/index',
    '/enhance-prompt',
    '/plan',
    '/review-changes',
    '/review-git-diff',
    '/review-auto',
]);

export function isHttpAuthEnabled(): boolean {
    return envBool(HTTP_AUTH_ENABLED_ENV, false);
}

/**
 * A "ready" auth policy means HTTP auth is enabled AND at least one
 * non-empty/non-whitespace token is configured. `parseHttpAuthTokenRegistry`
 * already discards whitespace-only token keys, so an empty registry here
 * covers both "no tokens configured" and "only blank tokens configured".
 *
 * This is the gate S1 uses to decide whether a non-loopback bind target is
 * allowed to open a listening socket.
 */
export function isHttpAuthPolicyReady(
    registry: ReadonlyMap<string, readonly HttpAuthScope[]> = parseHttpAuthTokenRegistry()
): boolean {
    return isHttpAuthEnabled() && registry.size > 0;
}

function isHttpAuthScope(value: string): value is HttpAuthScope {
    return (ALL_HTTP_AUTH_SCOPES as readonly string[]).includes(value);
}

export function parseHttpAuthTokenRegistry(
    raw = process.env[HTTP_AUTH_TOKENS_ENV]
): ReadonlyMap<string, readonly HttpAuthScope[]> {
    if (raw === undefined || raw.trim() === '') {
        return new Map();
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`${HTTP_AUTH_TOKENS_ENV} must be valid JSON`);
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${HTTP_AUTH_TOKENS_ENV} must be a JSON object mapping tokens to scope arrays`);
    }

    const registry = new Map<string, readonly HttpAuthScope[]>();
    let position = 0;
    for (const [token, scopesValue] of Object.entries(parsed)) {
        position += 1;
        if (!token.trim()) {
            continue;
        }
        if (!Array.isArray(scopesValue)) {
            throw new Error(`${HTTP_AUTH_TOKENS_ENV} entry #${position} must be a scope array`);
        }

        const scopes = scopesValue.map((scope) => {
            if (typeof scope !== 'string' || !isHttpAuthScope(scope)) {
                throw new Error(
                    `${HTTP_AUTH_TOKENS_ENV} entry #${position} contains an invalid scope; use one of ${ALL_HTTP_AUTH_SCOPES.join(", ")}`
                );
            }
            return scope;
        });

        registry.set(token, scopes);
    }

    return registry;
}

export function extractBearerToken(req: Request): string | null {
    const authorization = req.headers.authorization;
    const headerValue = Array.isArray(authorization) ? authorization[0] : authorization;
    if (typeof headerValue !== 'string') {
        return null;
    }

    const match = headerValue.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        return null;
    }

    const token = match[1]?.trim();
    return token ? token : null;
}

export function resolveTokenScopes(
    token: string,
    registry: ReadonlyMap<string, readonly HttpAuthScope[]> = parseHttpAuthTokenRegistry()
): readonly HttpAuthScope[] | null {
    const scopes = registry.get(token);
    return scopes ?? null;
}

export function hasRequiredScope(
    grantedScopes: readonly HttpAuthScope[],
    requiredScope: HttpAuthScope
): boolean {
    return grantedScopes.includes(requiredScope);
}

function resolveMcpMessageScope(message: unknown): HttpAuthScope | null {
    const method = message && typeof message === 'object' && 'method' in message
        ? message.method
        : undefined;
    if (typeof method !== 'string') {
        return HTTP_AUTH_SCOPES.TOOLS_READ;
    }
    if (method === 'notifications/initialized') {
        return null;
    }
    if (method === 'tools/call') {
        return HTTP_AUTH_SCOPES.TOOLS_WRITE;
    }
    if (method.startsWith('resources/')) {
        return HTTP_AUTH_SCOPES.RESOURCES_READ;
    }
    return HTTP_AUTH_SCOPES.TOOLS_READ;
}

/** The transport accepts JSON-RPC arrays. Authorize every member before dispatch;
 * no partial execution when one member needs a scope the caller does not have. */
export function resolveRequiredMcpScopes(req: Request): readonly HttpAuthScope[] {
    if (req.method === 'DELETE') {
        return [HTTP_AUTH_SCOPES.TASKS_CANCEL];
    }
    if (req.method === 'GET') {
        return [HTTP_AUTH_SCOPES.TOOLS_READ];
    }
    const messages = Array.isArray(req.body) && req.body.length > 0 ? req.body : [req.body];
    const scopes = new Set<HttpAuthScope>();
    for (const message of messages) {
        const scope = resolveMcpMessageScope(message);
        if (scope !== null) scopes.add(scope);
    }
    return [...scopes];
}

export function resolveRequiredApiScope(req: Request): HttpAuthScope {
    // Express matches these static routes case-insensitively and accepts a trailing slash.
    const normalizedPath = req.path.toLowerCase().replace(/\/+$/, '') || '/';

    if (req.method === 'GET') {
        return HTTP_AUTH_SCOPES.TOOLS_READ;
    }

    if (req.method === 'POST' && API_WRITE_PATHS.has(normalizedPath)) {
        return HTTP_AUTH_SCOPES.TOOLS_WRITE;
    }

    return HTTP_AUTH_SCOPES.TOOLS_READ;
}

export function authorizeHttpRequest(
    req: Request,
    options?: {
        requiredScope?: HttpAuthScope | null;
        resolveRequiredScope?: (req: Request) => HttpAuthScope | null;
        resolveRequiredScopes?: (req: Request) => readonly HttpAuthScope[];
        registry?: ReadonlyMap<string, readonly HttpAuthScope[]>;
    }
): HttpAuthDecision {
    const registry = options?.registry ?? parseHttpAuthTokenRegistry();
    const token = extractBearerToken(req);

    if (!token) {
        return {
            authorized: false,
            statusCode: 401,
            message: 'Missing or invalid authorization',
        };
    }

    const scopes = resolveTokenScopes(token, registry);
    if (!scopes) {
        return {
            authorized: false,
            statusCode: 401,
            message: 'Missing or invalid authorization',
        };
    }

    const singleScope = options?.requiredScope !== undefined
        ? options.requiredScope
        : options?.resolveRequiredScope?.(req) ?? null;
    const requiredScopes = options?.requiredScope === undefined && options?.resolveRequiredScopes
        ? options.resolveRequiredScopes(req)
        : singleScope === null ? [] : [singleScope];
    const missingScope = requiredScopes.find((scope) => !hasRequiredScope(scopes, scope));

    if (missingScope !== undefined) {
        return {
            authorized: false,
            statusCode: 403,
            message: `Insufficient scope: requires ${missingScope}`,
            scopes,
        };
    }

    return {
        authorized: true,
        scopes,
    };
}

export function createHttpAuthHook(
    registry: ReadonlyMap<string, readonly HttpAuthScope[]> = parseHttpAuthTokenRegistry()
): HttpAuthHook {
    return (req) => authorizeHttpRequest(req, {
        resolveRequiredScopes: resolveRequiredMcpScopes,
        registry,
    });
}
