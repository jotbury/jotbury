import { API_TOKEN_SCOPES } from './tokens/service.ts';

const errorResponseRef = { $ref: '#/components/schemas/ErrorResponse' };
const conflictResponseRef = { $ref: '#/components/schemas/ConflictErrorResponse' };

const standardErrors = {
  '400': {
    description: 'Invalid request parameters or body',
    content: { 'application/json': { schema: errorResponseRef } },
  },
  '401': {
    description: 'Missing, invalid, expired, or revoked API token',
    content: { 'application/json': { schema: errorResponseRef } },
  },
  '403': {
    description: 'Token lacks required scope or owner role lacks permission',
    content: { 'application/json': { schema: errorResponseRef } },
  },
  '404': {
    description: 'Resource not found in the token workspace',
    content: { 'application/json': { schema: errorResponseRef } },
  },
  '409': {
    description: 'Resource conflict',
    content: { 'application/json': { schema: errorResponseRef } },
  },
  '429': {
    description: 'Rate limit exceeded (see Retry-After header)',
    headers: {
      'Retry-After': {
        description: 'Seconds to wait before retrying',
        schema: { type: 'string' },
      },
    },
    content: { 'application/json': { schema: errorResponseRef } },
  },
};

export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Jotbury Public API',
      version: '1.0.0',
      description:
        'Versioned REST API for workspace integrations, scripts, and automation. Authenticate with a scoped personal API token (`Authorization: Bearer jotbury_pat_<secret>`). Each token is bound to a single workspace and its effective permissions are the intersection of its scopes and its creator’s current workspace role.',
    },
    servers: [{ url: '/', description: 'Current Jotbury server' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'jotbury_pat',
          description: 'Personal API token prefixed with `jotbury_pat_`.',
        },
      },
      schemas: {
        Scope: {
          type: 'string',
          enum: [...API_TOKEN_SCOPES],
        },
        ErrorBody: {
          type: 'object',
          required: ['code', 'message', 'requestId'],
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
            requestId: { type: 'string' },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            error: { $ref: '#/components/schemas/ErrorBody' },
          },
        },
        ConflictErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'requestId', 'currentVersion'],
              properties: {
                code: { type: 'string', const: 'conflict' },
                message: { type: 'string' },
                requestId: { type: 'string' },
                currentVersion: { type: 'integer' },
                updatedAt: { type: ['string', 'null'], format: 'date-time' },
              },
            },
          },
        },
        Page: {
          type: 'object',
          required: ['id', 'workspaceId', 'parentId', 'title', 'icon', 'position', 'isArchived', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            workspaceId: { type: 'string', format: 'uuid' },
            parentId: { type: ['string', 'null'], format: 'uuid' },
            title: { type: 'string' },
            icon: { type: ['string', 'null'] },
            position: { type: 'string' },
            isArchived: { type: 'boolean' },
            createdBy: { type: ['string', 'null'] },
            updatedBy: { type: ['string', 'null'] },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        Block: {
          type: 'object',
          required: ['id', 'pageId', 'workspaceId', 'position', 'type', 'version', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            pageId: { type: 'string', format: 'uuid' },
            workspaceId: { type: 'string', format: 'uuid' },
            parentId: { type: ['string', 'null'], format: 'uuid' },
            position: { type: 'string' },
            type: { type: 'string' },
            content: { type: ['string', 'null'] },
            props: { type: 'object' },
            version: { type: 'integer', minimum: 1 },
            createdBy: { type: ['string', 'null'] },
            updatedBy: { type: ['string', 'null'] },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        SearchHit: {
          type: 'object',
          required: ['id', 'title', 'icon', 'parentId', 'snippet', 'matchedIn'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            icon: { type: ['string', 'null'] },
            parentId: { type: ['string', 'null'], format: 'uuid' },
            snippet: { type: 'string' },
            matchedIn: { type: 'string', enum: ['title', 'body'] },
          },
        },
        CreatePageRequest: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 500 },
            parentId: { type: ['string', 'null'], format: 'uuid' },
            icon: { type: ['string', 'null'], maxLength: 16 },
          },
        },
        UpdatePageRequest: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 500 },
            icon: { type: ['string', 'null'], maxLength: 16 },
          },
        },
        PatchPageContentRequest: {
          type: 'object',
          required: ['op', 'content'],
          properties: {
            op: { type: 'string', enum: ['replace_section', 'insert_after'] },
            heading: { $ref: '#/components/schemas/HeadingRef', description: 'replace_section: the heading whose section is replaced.' },
            until: { $ref: '#/components/schemas/HeadingRef', description: 'replace_section: optional end heading (kept).' },
            afterIndex: { type: 'integer', minimum: -1, description: 'insert_after: zero-based top-level block; -1 inserts first.' },
            afterHeading: { $ref: '#/components/schemas/HeadingRef', description: 'insert_after: insert right after this heading.' },
            content: { type: 'array', maxItems: 2000, items: { type: 'object', required: ['type'] }, description: 'Top-level block nodes.' },
            baseVersion: { type: 'integer', minimum: 0 },
          },
        },
        HeadingRef: {
          type: 'object',
          required: ['text'],
          properties: {
            text: { type: 'string', minLength: 1, maxLength: 500 },
            level: { type: 'integer', minimum: 1, maximum: 4 },
            occurrence: { type: 'integer', minimum: 0, description: 'Required when the same heading text appears more than once.' },
          },
        },
        PutPageContentRequest: {
          type: 'object',
          required: ['document'],
          properties: {
            document: {
              description: 'Tiptap/ProseMirror JSON document object or JSON string (sanitised on write).',
              oneOf: [{ type: 'object' }, { type: 'string' }],
            },
            baseVersion: { type: 'integer', minimum: 1 },
            force: { type: 'boolean' },
          },
        },
      },
    },
    paths: {
      '/v1/openapi.json': {
        get: {
          summary: 'Get OpenAPI 3.1 specification',
          security: [],
          responses: {
            '200': {
              description: 'OpenAPI 3.1 JSON document',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/v1/me': {
        get: {
          summary: 'Inspect the current API token and bound workspace',
          'x-required-scope': 'workspace:read',
          responses: {
            '200': {
              description: 'Token metadata, workspace summary, and creator role',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['token', 'workspace', 'user'],
                    properties: {
                      token: {
                        type: 'object',
                        required: ['id', 'name', 'prefix', 'scopes', 'expiresAt', 'createdAt'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          name: { type: 'string' },
                          prefix: { type: 'string' },
                          scopes: { type: 'array', items: { $ref: '#/components/schemas/Scope' } },
                          expiresAt: { type: ['string', 'null'], format: 'date-time' },
                          createdAt: { type: 'string', format: 'date-time' },
                        },
                      },
                      workspace: {
                        type: 'object',
                        required: ['id', 'name', 'slug'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          name: { type: 'string' },
                          slug: { type: 'string' },
                        },
                      },
                      user: {
                        type: 'object',
                        required: ['id', 'role'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          role: { type: 'string', enum: ['owner', 'admin', 'editor', 'commenter', 'viewer'] },
                        },
                      },
                    },
                  },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/pages': {
        get: {
          summary: 'List pages in the token workspace',
          'x-required-scope': 'pages:read',
          parameters: [
            {
              name: 'parentId',
              in: 'query',
              required: false,
              description: 'Filter by parent page ID. Omit for top-level pages.',
              schema: { type: 'string' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            },
            {
              name: 'cursor',
              in: 'query',
              required: false,
              description: 'Opaque pagination cursor returned by the previous response.',
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated list of pages',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['items', 'nextCursor'],
                    properties: {
                      items: { type: 'array', items: { $ref: '#/components/schemas/Page' } },
                      nextCursor: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '429': standardErrors['429'],
          },
        },
        post: {
          summary: 'Create a page in the token workspace (the parent may be a database row)',
          'x-required-scope': 'pages:write',
          parameters: [
            { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreatePageRequest' },
              },
            },
          },
          responses: {
            '201': {
              description: 'Created page (without pages:read, also on an idempotent replay: only id, parentId, updatedAt)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['page'],
                    properties: { page: { $ref: '#/components/schemas/Page' } },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/pages/{id}': {
        get: {
          summary: 'Get a single page by ID',
          'x-required-scope': 'pages:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': {
              description: 'Page metadata',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['page'],
                    properties: { page: { $ref: '#/components/schemas/Page' } },
                  },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
        patch: {
          summary: 'Update a page title or icon',
          'x-required-scope': 'pages:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpdatePageRequest' },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Updated page (without pages:read only id and updatedAt; a title or icon equal to the stored one is recorded ' +
                'like a change)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['page'],
                    properties: { page: { $ref: '#/components/schemas/Page' } },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/pages/{id}/blocks': {
        get: {
          summary: 'List non-deleted blocks on a page',
          'x-required-scope': 'blocks:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            {
              name: 'limit',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            },
            {
              name: 'cursor',
              in: 'query',
              required: false,
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated list of blocks',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['items', 'nextCursor'],
                    properties: {
                      items: { type: 'array', items: { $ref: '#/components/schemas/Block' } },
                      nextCursor: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/pages/{id}/content': {
        put: {
          summary: 'Replace a page document content with optimistic version check',
          'x-required-scope': 'blocks:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PutPageContentRequest' },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Updated or created document block (without blocks:read only id, pageId, version, updatedAt; and the document ' +
                'already stored is written like a new one: version, history entry, audit row)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['block'],
                    properties: { block: { $ref: '#/components/schemas/Block' } },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '409': {
              description: 'Optimistic version conflict (stale baseVersion)',
              content: { 'application/json': { schema: conflictResponseRef } },
            },
            '429': standardErrors['429'],
          },
        },
        patch: {
          summary: 'Edit part of a page document: replace the content under a heading, or insert blocks after an anchor',
          description:
            'op "replace_section" replaces everything between the named heading and the end of its section ' +
            '(the next heading of the same or a higher level, or "until" when given); both headings stay. ' +
            'op "insert_after" inserts after a top-level block given by afterIndex (-1 = first) or afterHeading; ' +
            'with neither it appends. Every other block, and child pages, are untouched. baseVersion is an optional ' +
            'check against the document version (409 on mismatch). Content is sanitised like PUT. ' +
            'A stored document that cannot be read as a document is refused (400 invalid_document) and left untouched. ' +
            'A document nested deeper or larger than the limits is 400 invalid_document. Empty content is refused ' +
            '(400 invalid_input) before any anchor is looked at. Without blocks:read only insert_after with no anchor ' +
            '(end) or afterIndex -1 (start) is allowed; every other anchor is 403 read_scope_required before the page is ' +
            'read, and the response carries only id, pageId, version and updatedAt. With blocks:read the response is the ' +
            'full block, an edit that leaves the document unchanged writes nothing, and anchor failures are 404 ' +
            'heading_not_found or 400 ambiguous_heading / anchor_out_of_range.',
          'x-required-scope': 'blocks:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/PatchPageContentRequest' } } },
          },
          responses: {
            '200': {
              description:
                'Updated or created document block (full block with blocks:read; otherwise only id, pageId, version, updatedAt)',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['block'], properties: { block: { $ref: '#/components/schemas/Block' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '409': {
              description: 'Document version conflict (stale baseVersion)',
              content: { 'application/json': { schema: conflictResponseRef } },
            },
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/pages/{id}/comments': {
        get: {
          summary: 'List comment threads on a page (connection tokens)',
          'x-required-scope': 'pages:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': {
              description: 'Comment threads',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['threads'], properties: { threads: { type: 'array' } } },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
        post: {
          summary: 'Create a comment on a page (connection token with comment or edit level)',
          'x-required-scope': 'pages:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['body'], properties: { body: { type: 'string', maxLength: 4200 }, blockId: { type: ['string', 'null'] }, parentId: { type: ['string', 'null'], format: 'uuid' }, mentions: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 10 } } } } },
          },
          responses: {
            '201': {
              description: 'Created comment',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['comment'], properties: { comment: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/pages/{id}/suggestions': {
        get: {
          summary: 'List suggestions on a page (connection tokens)',
          'x-required-scope': 'pages:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'accepted', 'rejected'] } },
          ],
          responses: {
            '200': {
              description: 'Suggestions',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
        post: {
          summary: 'Create a page suggestion (connection token with suggest or edit level)',
          'x-required-scope': 'pages:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['document'], properties: { document: { oneOf: [{ type: 'object' }, { type: 'string' }] }, summary: { type: ['string', 'null'], maxLength: 200 } } } } },
          },
          responses: {
            '201': {
              description: 'Created suggestion',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['suggestion'], properties: { suggestion: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/search': {
        get: {
          summary: 'Search pages in the token workspace',
          'x-required-scope': 'search:read',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 100 } },
            {
              name: 'limit',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            },
          ],
          responses: {
            '200': {
              description: 'Search results',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['items'],
                    properties: {
                      items: { type: 'array', items: { $ref: '#/components/schemas/SearchHit' } },
                    },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/databases': {
        get: {
          summary: 'List databases in the token workspace',
          'x-required-scope': 'databases:read',
          responses: {
            '200': {
              description: 'Databases',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['items'],
                    properties: {
                      items: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['id', 'pageId', 'name', 'icon'],
                          properties: {
                            id: { type: 'string', format: 'uuid' },
                            pageId: { type: 'string', format: 'uuid' },
                            name: { type: 'string' },
                            icon: { type: ['string', 'null'] },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '429': standardErrors['429'],
          },
        },
        post: {
          summary: 'Create a database in the token workspace',
          'x-required-scope': 'databases:write',
          parameters: [
            { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 200 },
                    icon: { type: ['string', 'null'], maxLength: 16 },
                    description: { type: ['string', 'null'], maxLength: 2000 },
                    parentId: { type: ['string', 'null'], format: 'uuid', description: 'Page to put the database under; not a row page.' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Created database with its title property (without databases:read, also on a replay: only id and pageId)',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['database'], properties: { database: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '409': standardErrors['409'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/databases/{id}': {
        get: {
          summary: 'Get a database and its property schema',
          'x-required-scope': 'databases:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': {
              description: 'Database schema',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['database'], properties: { database: { type: 'object' } } },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/databases/{id}/query': {
        post: {
          summary: 'Query rows in a database with filter, sorts, and cursor pagination',
          'x-required-scope': 'databases:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    filter: { type: 'object' },
                    sorts: { type: 'array', maxItems: 3 },
                    limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
                    cursor: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Paginated rows',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['items', 'nextCursor'],
                    properties: {
                      items: { type: 'array', items: { type: 'object' } },
                      nextCursor: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/databases/{id}/rows': {
        post: {
          summary: 'Create a row in a database',
          'x-required-scope': 'databases:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    title: { type: 'string', maxLength: 500 },
                    icon: { type: ['string', 'null'], maxLength: 16 },
                    values: {
                      type: 'object',
                      description: 'Property id or name to value. Without databases:read a name is never refused: a name that matches no property, or whose value does not fit it (also a computed property), is skipped silently, so a mistyped name is dropped without an error; values keyed by property id keep their errors.',
                    },
                    document: {
                      description: 'Optional page body (Tiptap JSON object or JSON string), written with the row in one transaction.',
                      oneOf: [{ type: 'object' }, { type: 'string' }],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description:
                'Created row (full row with databases:read; otherwise only id, databaseId, version, updatedAt, also on an idempotent replay)',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['row'], properties: { row: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/databases/{id}/properties': {
        post: {
          summary: 'Add a property to a database',
          'x-required-scope': 'databases:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'type'],
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 100 },
                    type: { type: 'string' },
                    config: { type: 'object' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description:
                'Created property. Without databases:read only id, databaseId and type, and a name already taken is stored ' +
                'as the first free numbered one ("Name 2") instead of 409; a formula property needs databases:read (403 ' +
                'read_scope_required).',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['property'], properties: { property: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '409': standardErrors['409'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/databases/{id}/properties/{propId}': {
        patch: {
          summary:
            'Rename a database property (refused with 423 while the database is locked). Needs databases:read as well: ' +
            'without it every rename is 403 read_scope_required, before anything is read.',
          'x-required-scope': 'databases:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'propId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: { name: { type: 'string', minLength: 1, maxLength: 100 } },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Renamed property',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['property'], properties: { property: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '409': standardErrors['409'],
            '429': standardErrors['429'],
          },
        },
      },
      '/v1/rows/{id}': {
        get: {
          summary: 'Get a database row',
          'x-required-scope': 'databases:read',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': {
              description: 'Database row',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['row'], properties: { row: { type: 'object' } } },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
        patch: {
          summary: 'Update a database row',
          'x-required-scope': 'databases:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    title: { type: 'string', maxLength: 500 },
                    icon: { type: ['string', 'null'], maxLength: 16 },
                    values: {
                      type: 'object',
                      description: 'Property id or name to value. Without databases:read a name is never refused: a name that matches no property, or whose value does not fit it (also a computed property), is skipped silently, so a mistyped name is dropped without an error; values keyed by property id keep their errors. An update that sent any value writes the row (its version moves) even if every value was skipped.',
                    },
                    expectedUpdatedAt: {
                      type: 'string',
                      format: 'date-time',
                      description: 'Optional: the row updatedAt you last read. If the row changed since, the write is refused with 409 and nothing is changed. Compares the clock only; prefer expectedVersion.',
                    },
                    expectedVersion: {
                      type: 'integer',
                      minimum: 0,
                      description: 'Optional: the row version you last read (the `version` field of a row). Every committed change to the row, including a change made from another database through a two-way relation, moves it by one, so a stale value is always refused with 409 (currentVersion in the error) and nothing is changed.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated row (full row with databases:read; otherwise only id, databaseId, version, updatedAt)',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['row'], properties: { row: { type: 'object' } } },
                },
              },
            },
            '400': standardErrors['400'],
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
        delete: {
          summary: 'Move a database row to trash (soft delete)',
          'x-required-scope': 'databases:write',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': {
              description: 'Trashed row',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['ok', 'id'], properties: { ok: { type: 'boolean' }, id: { type: 'string', format: 'uuid' } } },
                },
              },
            },
            '401': standardErrors['401'],
            '403': standardErrors['403'],
            '404': standardErrors['404'],
            '429': standardErrors['429'],
          },
        },
      },
    },
  };
}
