import { z } from 'zod';

/**
 * Shared JSON schemas for the OpenAPI document. Requests are still validated by zod in each
 * route (see `setValidatorCompiler` in app.ts), so these schemas describe the API and shape
 * responses. They never reject a request on their own.
 */

/** Token amounts are NUMERIC columns, returned as decimal strings and never as JS numbers. */
export const amount = {
  type: 'string',
  pattern: '^\\d+$',
  description: 'Token amount in stroops, as a decimal string',
} as const;

export const nullableString = { type: ['string', 'null'] } as const;
export const nullableInteger = { type: ['integer', 'null'] } as const;
export const dateTime = { type: 'string', format: 'date-time' } as const;
export const nullableDateTime = { type: ['string', 'null'], format: 'date-time' } as const;

export const pagination = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  offset: { type: 'integer', minimum: 0, default: 0 },
} as const;

/** Query string for every list route that accepts `limit` and `offset`. */
export const paginationQuery = { type: 'object', properties: pagination } as const;

/** Error envelope returned by the global error handler and by individual routes. */
export const errorBody = {
  type: 'object',
  properties: {
    error: { type: 'string', description: 'Machine readable error code' },
    message: { type: 'string' },
    requestId: { type: 'string', description: 'Same value as the X-Request-Id response header' },
    issues: {
      type: 'array',
      description: 'Field level problems, present on validation errors',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, message: { type: 'string' } },
      },
    },
  },
} as const;

export const errorResponse = (description: string) => ({ ...errorBody, description }) as const;

/** A proof file as the API returns it, in proof uploads, campaign proofs and releases. */
export const proofFile = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    type: { type: 'string' },
    size: { type: 'integer' },
    url: { type: 'string' },
    thumbnailUrl: { type: 'string' },
    sha256: nullableString,
  },
} as const;

/**
 * Converts a zod schema to the JSON Schema that OpenAPI documents. Input shape, so fields with
 * defaults are optional. Campaign ids are bigints in zod but digit strings on the wire.
 */
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema._zod.def.type === 'bigint') {
        jsonSchema.type = 'string';
        jsonSchema.pattern = '^\\d+$';
      }
    },
  });
  delete json.$schema;
  return json;
}

/**
 * Route options that document a route in OpenAPI: its summary, path params, query string and
 * responses. Fastify neither validates nor serializes with these schemas. The handlers keep
 * parsing with zod, and responses are sent exactly as the handler returns them, so a documented
 * response can never drop or reshape a field.
 */
export function documentRoute(options: {
  tag: string;
  summary?: string;
  description?: string;
  params?: z.ZodType;
  querystring?: z.ZodType;
  body?: z.ZodType;
  response?: Record<number, object>;
}) {
  return {
    schema: {
      tags: [options.tag],
      ...(options.summary !== undefined && { summary: options.summary }),
      ...(options.description !== undefined && { description: options.description }),
      ...(options.params && { params: jsonSchema(options.params) }),
      ...(options.querystring && { querystring: jsonSchema(options.querystring) }),
      ...(options.body && { body: jsonSchema(options.body) }),
      ...(options.response && { response: options.response }),
    },
    validatorCompiler: () => () => true,
    serializerCompiler: () => (data: unknown) => JSON.stringify(data),
  };
}
