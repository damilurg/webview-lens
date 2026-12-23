// The Model Context Protocol for coding agents, tools only: a JSON-RPC message in, the reply out.
// No I/O here; `webview-lens mcp` connects it to stdin and stdout.
//
// Two eras of the protocol are served. Since 2026-07-28 every request carries its version in `_meta`
// and there is no handshake; before that a client sent `initialize` first. A client may probe with
// `server/discover`, give up waiting and then send `initialize`, so both stay open at all times.

import { type Decoder, num, oneOf, rec, str } from '../shared/decode.ts';
import { errorMessage } from '../shared/utils.ts';
import { redactSecrets } from './redact.ts';

export const MCP_VERSION = '2026-07-28';

/** Versions with the `initialize` handshake, newest first. */
export const MCP_HANDSHAKE_VERSIONS = [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
] as const;

export const MCP_ERRORS = {
    parse: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    unsupportedVersion: -32022,
} as const;

const META = 'io.modelcontextprotocol/';

/** The tool list is fixed for the life of the process. */
const CACHE = { ttlMs: 3_600_000, cacheScope: 'private' } as const;

/** An image for the agent; `data` is base64. */
export interface McpImage {
    mimeType: string;
    data: string;
}

export interface McpTool {
    name: string;
    description: string;
    /** Arguments it takes. They arrive as sent: `run` decodes them. */
    input?: Readonly<Record<string, { type: 'string'; description: string }>>;
    /** Names of the arguments it cannot do without. */
    required?: readonly string[];
    /** It does something to the page, which a client may ask the person about first. */
    changesPage?: true;
    /**
     * Runs the tool. The value is sent as JSON, after it the images passed to `attach`; a thrown
     * error is shown to the agent as text.
     */
    run(
        args: Readonly<Record<string, unknown>>,
        attach: (image: McpImage) => void,
    ): Promise<object>;
}

export interface McpServerOptions {
    name: string;
    version: string;
    instructions: string;
    tools: readonly McpTool[];
}

type RequestId = string | number;
type Reply = Record<string, unknown>;

const requestId: Decoder<RequestId> = (input) => {
    const number = num(input);

    return str(input) ?? (Number.isInteger(number) ? number : undefined);
};

const failure = (
    id: RequestId | undefined,
    code: number,
    message: string,
    data?: object,
): Reply => ({
    jsonrpc: '2.0',
    ...(id !== undefined ? { id } : {}),
    error: { code, message, ...(data ? { data } : {}) },
});

/** The reply to a line that is not JSON. */
export const mcpParseError = (): Reply => failure(undefined, MCP_ERRORS.parse, 'Parse error');

/** Handles one message; `undefined` when it needs no reply (a notification). */
export type McpHandler = (message: unknown) => Promise<Reply | undefined>;

export const createMcpHandler = ({
    name,
    version,
    instructions,
    tools,
}: McpServerOptions): McpHandler => {
    const serverInfo = { name, version };
    const capabilities = { tools: {} };
    let handshakeDone = false;

    const listTools = () => ({
        tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: {
                type: 'object',
                ...(tool.input ? { properties: tool.input } : {}),
                ...(tool.required ? { required: tool.required } : {}),
                additionalProperties: false,
            },
            annotations: tool.changesPage
                ? { readOnlyHint: false, destructiveHint: true }
                : { readOnlyHint: true },
        })),
    });

    const callTool = async (tool: McpTool, args: Record<string, unknown>): Promise<Reply> => {
        const images: McpImage[] = [];

        try {
            const value = await tool.run(args, (image) => images.push(image));

            return {
                content: [
                    { type: 'text', text: JSON.stringify(value, null, 2) },
                    ...images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data })),
                ],
                structuredContent: value,
            };
        } catch (error) {
            // A driver's error can name the page with its whole address.
            const text = redactSecrets(errorMessage(error));

            return { content: [{ type: 'text', text }], isError: true };
        }
    };

    const success = (id: RequestId, result: Reply, isCurrent: boolean): Reply => ({
        jsonrpc: '2.0',
        id,
        result: isCurrent
            ? { resultType: 'complete', ...result, _meta: { [`${META}serverInfo`]: serverInfo } }
            : result,
    });

    return async (message) => {
        const request = rec(message);
        const method = str(request?.method);

        if (!request || request.jsonrpc !== '2.0') {
            return failure(undefined, MCP_ERRORS.invalidRequest, 'Invalid request');
        }
        // A notification, or a client's reply to something this server never asks.
        if (request.id === undefined || method === undefined) return undefined;

        const id = requestId(request.id);

        if (id === undefined) {
            return failure(undefined, MCP_ERRORS.invalidRequest, 'Invalid request id');
        }

        const params = rec(request.params);

        if (method === 'initialize') {
            handshakeDone = true;

            return success(
                id,
                {
                    protocolVersion:
                        oneOf(MCP_HANDSHAKE_VERSIONS)(params?.protocolVersion) ??
                        MCP_HANDSHAKE_VERSIONS[0],
                    capabilities,
                    serverInfo,
                    instructions,
                },
                false,
            );
        }

        const meta = rec(params?._meta);
        const requested = str(meta?.[`${META}protocolVersion`]);
        const isCurrent = requested !== undefined;

        if (!isCurrent && (!handshakeDone || method === 'server/discover')) {
            return failure(
                id,
                MCP_ERRORS.invalidParams,
                `Missing _meta["${META}protocolVersion"] (or send initialize first)`,
            );
        }
        if (isCurrent && requested !== MCP_VERSION) {
            return failure(id, MCP_ERRORS.unsupportedVersion, 'Unsupported protocol version', {
                supported: [MCP_VERSION],
                requested,
            });
        }
        if (isCurrent && !rec(meta?.[`${META}clientCapabilities`])) {
            return failure(
                id,
                MCP_ERRORS.invalidParams,
                `Missing _meta["${META}clientCapabilities"]`,
            );
        }

        if (method === 'server/discover') {
            return success(
                id,
                { supportedVersions: [MCP_VERSION], capabilities, instructions, ...CACHE },
                true,
            );
        }
        if (method === 'ping' && !isCurrent) return success(id, {}, false);
        if (method === 'tools/list') {
            return success(id, { ...listTools(), ...(isCurrent ? CACHE : {}) }, isCurrent);
        }
        if (method === 'tools/call') {
            const tool = tools.find((candidate) => candidate.name === params?.name);

            if (!tool) {
                return failure(id, MCP_ERRORS.invalidParams, `Unknown tool: ${str(params?.name)}`);
            }

            return success(id, await callTool(tool, rec(params?.arguments) ?? {}), isCurrent);
        }

        return failure(id, MCP_ERRORS.methodNotFound, `Method not found: ${method}`);
    };
};
