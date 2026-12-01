import { describe, expect, it } from "vitest";
import { Type, type Schema } from "@google/genai";
import { stripAddedNulls, toStrictJsonSchema, type JsonSchema } from "../../src/llm/jsonSchema.js";
import { BATCH_GEMINI_RESPONSE_SCHEMA } from "../../src/llm/extractor.schema.js";
import { COMPOSER_RESPONSE_SCHEMA } from "../../src/llm/composer.prompts.js";

/**
 * Bộ chuyển Google `Schema` → JSON Schema strict (Groq/Cloudflare).
 *
 * Strict mode từ chối CẢ request nếu sai một chỗ, và lỗi đó chỉ lộ ra khi Groq thật sự được gọi —
 * tức là đúng ngày Gemini miễn phí hết hạn ngạch. Test chạy trên chính hai schema thật đang dùng,
 * không phải schema mẫu, để một trường mới thêm vào sau này cũng bị kiểm.
 */

/** Đi qua mọi object trong schema, trả về danh sách vi phạm luật strict. */
function strictViolations(schema: JsonSchema, path = "$"): string[] {
    const problems: string[] = [];
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    if (types.includes("object")) {
        if (schema.additionalProperties !== false) problems.push(`${path}: thiếu additionalProperties:false`);
        const keys = Object.keys(schema.properties ?? {});
        const required = new Set(schema.required ?? []);
        for (const key of keys) if (!required.has(key)) problems.push(`${path}.${key}: không nằm trong required`);
        for (const [key, child] of Object.entries(schema.properties ?? {})) {
            problems.push(...strictViolations(child, `${path}.${key}`));
        }
    }
    if (schema.items) problems.push(...strictViolations(schema.items, `${path}[]`));
    for (const option of schema.anyOf ?? []) problems.push(...strictViolations(option, path));
    if (schema.enum && types.includes("null") && !schema.enum.includes(null)) {
        problems.push(`${path}: cho phép null nhưng enum thiếu null`);
    }
    return problems;
}

describe("toStrictJsonSchema", () => {
    it.each([
        ["trích xuất (lô)", BATCH_GEMINI_RESPONSE_SCHEMA],
        ["soạn bài", COMPOSER_RESPONSE_SCHEMA],
    ])("schema %s thật đạt mọi luật strict", (_name, schema) => {
        expect(strictViolations(toStrictJsonSchema(schema))).toEqual([]);
    });

    it("nullable → kiểu hợp với null; enum nullable có cả null trong enum", () => {
        const converted = toStrictJsonSchema(BATCH_GEMINI_RESPONSE_SCHEMA);
        const item = converted.properties?.items?.items;
        expect(item?.properties?.price_vnd?.type).toEqual(["number", "null"]);
        expect(item?.properties?.utilities?.properties?.service_fee_unit).toMatchObject({
            type: ["string", "null"],
            enum: ["per_person", "flat", null],
        });
        // Không nullable thì giữ nguyên, không tự thêm null.
        expect(item?.properties?.is_listing?.type).toBe("boolean");
        expect(item?.properties?.index?.type).toBe("integer");
    });

    it("trường ngoài required của Google vẫn bị buộc vào required, diễn đạt 'có thể thiếu' bằng null", () => {
        const schema: Schema = {
            type: Type.OBJECT,
            properties: { a: { type: Type.STRING }, b: { type: Type.STRING } },
            required: ["a"],
        };
        expect(toStrictJsonSchema(schema)).toEqual({
            type: "object",
            properties: { a: { type: "string" }, b: { type: ["string", "null"] } },
            required: ["a", "b"],
            additionalProperties: false,
        });
    });

    it("giữ description (là chỗ chứa hướng dẫn cho model), bỏ từ khoá strict không hỗ trợ", () => {
        const converted = toStrictJsonSchema({
            type: Type.STRING,
            description: "Giá điện",
            format: "date-time",
            pattern: ".*",
        } as Schema);
        expect(converted).toEqual({ type: "string", description: "Giá điện" });
    });
});

describe("stripAddedNulls", () => {
    const schema: Schema = {
        type: Type.OBJECT,
        properties: {
            a: { type: Type.STRING },
            b: { type: Type.STRING },
            c: { type: Type.STRING, nullable: true },
            list: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { x: { type: Type.STRING } } } },
        },
        required: ["a"],
    };

    it("gỡ null chỉ-strict-mới-có, giữ null của trường nullable thật, đi sâu vào mảng", () => {
        expect(stripAddedNulls({ a: "1", b: null, c: null, list: [{ x: null }, { x: "y" }] }, schema)).toEqual({
            a: "1",
            c: null,
            list: [{}, { x: "y" }],
        });
    });

    it("schema thật không có trường tuỳ chọn nào → kết quả giữ nguyên", () => {
        const value = { items: [{ index: 1, price_vnd: null, address: { raw: null } }] };
        expect(stripAddedNulls(value, BATCH_GEMINI_RESPONSE_SCHEMA)).toEqual(value);
    });
});
