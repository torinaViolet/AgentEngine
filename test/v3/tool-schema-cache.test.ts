import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { Tool, ToolArgumentsError } from "../../src/tool";

describe("tool validator cache", () => {
    it("compiles equivalent schemas once and keeps each tool's behavior and errors separate", context => {
        const compile = context.mock.method(Ajv.prototype, "compile");
        const parameters = {
            type: "object",
            required: ["url"],
            properties: { url: { type: "string", format: "uri" }, limit: { type: "integer" } },
        };
        const first = Tool.define({ name: "first", parameters, execute: () => "first" });
        const second = Tool.define({
            name: "second",
            parameters: {
                properties: { limit: { type: "integer" }, url: { format: "uri", type: "string" } },
                required: ["url"],
                type: "object",
            },
            execute: () => "second",
            requiresApproval: true,
        });

        assert.equal(compile.mock.callCount(), 1);
        assert.equal(first.requiresApproval, false);
        assert.equal(second.requiresApproval, true);
        const call = { toolCallId: "call", toolExecutionId: "execution", throwIfAborted() {} };
        const args = { url: "https://example.com", limit: 2 };
        assert.equal(first.execute(first.validate(args), call), "first");
        assert.equal(second.execute(second.validate(args), call), "second");

        parameters.properties.url.format = "email";
        assert.equal(first.validate(args), args);
        assert.throws(() => first.validate({ url: "invalid" }), /must match format "uri"/);
        assert.throws(() => second.validate([]), { name: "ToolArgumentsError", message: "Tool arguments must be an object" });
    });

    it("uses the selected draft and isolates distinct schemas with the same identifier", context => {
        const draft07 = context.mock.method(Ajv.prototype, "compile");
        const draft2020 = context.mock.method(Ajv2020.prototype, "compile");
        const parameters = {
            $id: "https://schemas.example/tool-cache-draft",
            type: "object",
            properties: { item: { type: "string" } },
            required: ["item"],
        };
        const tool = Tool.define({ name: "draft07", parameters, execute() {} });
        const modern = Tool.define({
            name: "draft2020",
            parameters: { ...parameters, $schema: "https://json-schema.org/draft/2020-12/schema", unevaluatedProperties: false },
            execute() {},
        });
        Tool.define({ ...modern.definition, execute() {} });
        const changed = Tool.define({
            name: "changed",
            parameters: { ...parameters, properties: { item: { type: "integer" } } },
            execute() {},
        });

        assert.equal(draft07.mock.callCount(), 2);
        assert.equal(draft2020.mock.callCount(), 1);
        assert.deepEqual(tool.validate({ item: "text", extra: 1 }), { item: "text", extra: 1 });
        assert.throws(() => modern.validate({ item: "text", extra: 1 }), ToolArgumentsError);
        assert.throws(() => changed.validate({ item: "text" }), ToolArgumentsError);
        assert.deepEqual(changed.validate({ item: 2 }), { item: 2 });
    });

    it("lets Ajv validate inputs that cannot be represented losslessly in JSON", () => {
        function toolWithEnum(value: unknown) {
            return Tool.define({
                name: "enum",
                parameters: { type: "object", properties: { value: { enum: [value] } } },
                execute() {},
            });
        }
        assert.deepEqual(toolWithEnum(null).validate({ value: null }), { value: null });
        assert.throws(() => toolWithEnum(NaN).validate({ value: null }), ToolArgumentsError);
        assert.throws(() => toolWithEnum(undefined));
    });

    it("evicts the least recently used validator when the cache is full", context => {
        const validator = new Ajv().compile({ type: "object" });
        const compile = context.mock.method(Ajv.prototype, "compile", () => validator);
        function toolWithSchema(index: number) {
            return Tool.define({
                name: "cache_entry",
                parameters: { type: "object", title: `Cache eviction fixture ${index}` },
                execute() {},
            });
        }
        for (let index = 0; index < 128; index++) toolWithSchema(index);
        toolWithSchema(0);
        toolWithSchema(128);
        toolWithSchema(0);
        assert.equal(compile.mock.callCount(), 129);
        toolWithSchema(1);
        assert.equal(compile.mock.callCount(), 130);
    });
});
