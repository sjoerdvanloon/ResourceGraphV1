// The contract of the C# worker's API (dotnet/src/ResourceGraph.Arranging.Worker/Arranging.cs), OpenAPI 3.1. The site
// serves it as /schemas/arrange-openapi.v3.json (`npm run schemas` writes it), next to the request and result schemas it
// is built from. tests/arrange-contract.test.ts holds its operations against the C# source.
import { TYPED_REQUEST_SCHEMA, TYPED_RESULT_SCHEMA } from "./typed.ts";

export const ARRANGE_OPENAPI_FILE = "public/schemas/arrange-openapi.v3.json";
export const ARRANGE_OPENAPI_URL = "/schemas/arrange-openapi.v3.json";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const answer = (description: string, schema: object, headers?: object) => ({ description, ...(headers ? { headers } : {}), content: { "application/json": { schema } } });
const problem = (description: string) => answer(description, ref("Problem"));
/** A schema as a part of this document: its own address and dialect belong to the separate file. */
const part = ({ $schema: _dialect, $id: _address, ...schema }: { $schema: string; $id: string } & Record<string, unknown>) => schema;

const runId = { name: "id", in: "path", required: true, schema: { type: "string" }, description: "The run's id: runId in the answer to the request." };
const text = { type: "string" };
const time = { type: "string", format: "date-time" };
const action = { enum: ["arrange", "destroy"] };
const status = { enum: ["queued", "running", "ready", "failed", "destroyed"] };
const count = { type: "integer", minimum: 0 };

/** What any call can get: with keys on 401 and 503, without them 403 for a caller on another computer. */
const refused = {
  "401": problem("The worker asks for a key, and there is none, or it is wrong, expired or revoked."),
  "403": { description: "The key does not have the right this needs (then the reason is in errors), or the worker has no keys and only answers its own computer (then without a body)." },
  "503": problem("The worker cannot reach its database. Nothing was done."),
};
const notFound = { description: "There is no such run. No body." };
const accepted = answer("The run is queued.", ref("Accepted"));

export const ARRANGE_OPENAPI = {
  openapi: "3.1.0",
  info: {
    title: "Resource Graph: arranging and destroying test data",
    version: "3.0.0",
    description:
      "Send a graph of resources to make (or to take down again), follow it live, and collect the result with its passwords once. The version is that of the " +
      "request and the result. C# callers use the client in ResourceGraph.Arranging (dotnet/README.md) instead of calling this themselves.",
  },
  servers: [
    { url: "https://arrange.sjoerdvanloon.nl", description: "The online worker. It sleeps after 15 quiet minutes and needs about a minute to wake." },
    { url: "http://localhost:5310", description: "A worker on this computer (npm run worker)" },
  ],
  security: [{ key: [] }],
  tags: [{ name: "Runs", description: "Arrange, destroy, follow and collect" }],
  paths: {
    "/api/arrange": {
      post: {
        tags: ["Runs"], operationId: "startRun", summary: "Arrange a graph, or destroy one",
        description: "Checked completely before anything is made. Needs the right arrange:run, or arrange:destroy for the action destroy.",
        requestBody: { required: true, content: { "application/json": { schema: ref("Request") } } },
        responses: {
          "202": accepted,
          "400": problem("The request is not right; every reason is in the list."),
          "409": problem("This requestId was already received, or the run to destroy is not finished yet."),
          "415": { description: "Not sent as application/json. No body." },
          ...refused,
        },
      },
      get: {
        tags: ["Runs"], operationId: "listRuns", summary: "The newest runs",
        parameters: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } }],
        responses: { "200": answer("The runs, newest first.", { type: "object", required: ["runs"], properties: { runs: { type: "array", items: ref("RunSummary") } } }), ...refused },
      },
    },
    "/api/arrange/{id}": {
      parameters: [runId],
      get: {
        tags: ["Runs"], operationId: "getRun", summary: "The result so far, without passwords",
        parameters: [{ name: "wait", in: "query", schema: { type: "integer", minimum: 0, maximum: 30 }, description: "Wait up to this many seconds for the run to end." }],
        responses: { "200": answer("The result as it is now.", ref("Result")), "404": notFound, ...refused },
      },
      delete: {
        tags: ["Runs"], operationId: "destroyRun", summary: "Destroy what this run made",
        description: "Starts a new run that does it. Needs the right arrange:destroy.",
        responses: { "202": accepted, "400": problem("This run made nothing that can be destroyed."), "404": notFound, "409": problem("The run is not finished yet."), ...refused },
      },
    },
    "/api/arrange/{id}/claim": {
      parameters: [runId],
      post: {
        tags: ["Runs"], operationId: "claimResult", summary: "Collect the finished result with its passwords, once",
        parameters: [{ name: "X-Arrange-Claim", in: "header", required: true, schema: text, description: "claim in the answer to the request." }],
        responses: {
          "200": answer("The result, with the values named in secrets.", ref("Result")),
          "404": notFound,
          "409": problem("Not finished yet, already collected, a wrong claim, or the worker started again since (passwords are never saved)."),
          ...refused,
        },
      },
    },
    "/api/arrange/{id}/events": {
      parameters: [runId],
      get: {
        tags: ["Runs"], operationId: "followRun", summary: "The events of a run as they happen",
        description:
          "Server-sent events, from the start of the run. Each message has an id and, as data, a JSON list of events (README, \"Events\"); a message with the " +
          "event name \"end\" is the last one. A stream that closes without it goes on after a new call with Last-Event-ID.",
        parameters: [{ name: "Last-Event-ID", in: "header", schema: { type: "integer", minimum: 0 }, description: "Only what came after the message with this id." }],
        responses: { "200": { description: "The stream.", content: { "text/event-stream": { schema: text } } }, "404": notFound, ...refused },
      },
    },
  },
  components: {
    securitySchemes: {
      key: { type: "http", scheme: "bearer", bearerFormat: "rgk_…", description: "Made on the site's admin page. Every key may read; arrange:run and arrange:destroy are separate rights. A worker without keys only answers its own computer." },
    },
    schemas: {
      Request: part(TYPED_REQUEST_SCHEMA),
      Result: part(TYPED_RESULT_SCHEMA),
      Accepted: {
        type: "object",
        required: ["runId", "status", "claim", "events", "watch"],
        properties: {
          runId: text,
          status,
          claim: { type: "string", description: "Collects the result with its passwords, once. Only in this answer." },
          events: { type: "string", format: "uri", description: "The run's event stream." },
          watch: { type: "string", format: "uri", description: "The page on the Resource Graph site that shows it live." },
        },
      },
      RunSummary: {
        type: "object",
        description: "One line in the list. A field without a value is left out.",
        required: ["runId", "requestId", "action", "status", "environment", "createdAt", "resources", "failed"],
        properties: {
          runId: text,
          requestId: text,
          name: text,
          action,
          status: { ...status, description: "How the run itself ended; a later destroy does not change it." },
          environment: text,
          createdAt: time,
          startedAt: time,
          endedAt: time,
          resources: count,
          failed: count,
          stillThere: { ...count, description: "For an arrange run: what it made and no later run deleted." },
          destroyedBy: { type: "string", description: "The newest run that deleted something this run made." },
        },
      },
      Problem: { type: "object", required: ["errors"], properties: { errors: { type: "array", items: text, description: "Sentences that say what is wrong." } } },
    },
  },
};
