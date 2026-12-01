import type { Schema } from "@google/genai";

/**
 * Chuyển `Schema` của Google (dùng cho Gemini) sang JSON Schema dạng STRICT của chuẩn OpenAI
 * (`response_format: { type: "json_schema", json_schema: { strict: true, schema } }`), để các nhà
 * cung cấp khác (Groq, Cloudflare…) dùng chung đúng một hợp đồng với Gemini.
 *
 * Chỉ có một nguồn sự thật: `GEMINI_RESPONSE_SCHEMA`/`COMPOSER_RESPONSE_SCHEMA` vẫn là bản viết
 * tay, bản JSON Schema luôn SINH RA từ đó. Viết tay bản thứ hai thì hai bên sẽ lệch nhau lúc nào
 * không hay, và lệch nghĩa là một nhà cung cấp trả về đúng schema của nó mà sai schema của zod.
 *
 * Luật strict mode, phải đúng hết, sai một chỗ là cả request bị trả 400:
 * - Mọi object có `additionalProperties: false`.
 * - MỌI thuộc tính đều nằm trong `required`. Trường "có thể không có" diễn đạt bằng kiểu hợp với
 *   null (`["string", "null"]`), không phải bằng cách bỏ khỏi `required`.
 * - Chỉ một tập con từ khoá được hỗ trợ — các từ khoá khác (format, minItems, pattern…) bị bỏ đi
 *   thay vì mạo hiểm bị từ chối. Mất chúng không sao: zod phía sau vẫn kiểm tra lại toàn bộ.
 *
 * Trường nào Google để NGOÀI `required` mà không `nullable` thì bản strict buộc phải cho phép null
 * (không có cách nào khác để nói "có thể thiếu"). `stripAddedNulls` gỡ đúng những null đó ra khỏi
 * kết quả để nơi gọi nhận lại hình dạng như Gemini trả, thay vì một giá trị null nó không lường.
 */

export type JsonSchema = {
    type?: string | string[];
    description?: string;
    enum?: Array<string | number | boolean | null>;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    additionalProperties?: false;
    items?: JsonSchema;
    anyOf?: JsonSchema[];
};

const TYPE_MAP: Record<string, string> = {
    STRING: "string",
    NUMBER: "number",
    INTEGER: "integer",
    BOOLEAN: "boolean",
    ARRAY: "array",
    OBJECT: "object",
    NULL: "null",
};

function jsonType(schema: Schema): string | undefined {
    if (schema.type === undefined) return undefined;
    const mapped = TYPE_MAP[String(schema.type).toUpperCase()];
    if (!mapped) throw new Error(`Kiểu schema Google không chuyển được sang JSON Schema: ${String(schema.type)}`);
    return mapped;
}

/** Thêm null vào một schema đã chuyển: vào `type` (và `enum`, nếu có) hoặc vào `anyOf`. */
function withNull(schema: JsonSchema): JsonSchema {
    if (schema.anyOf) {
        return schema.anyOf.some((option) => option.type === "null")
            ? schema
            : { ...schema, anyOf: [...schema.anyOf, { type: "null" }] };
    }
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    if (types.includes("null")) return schema;
    const result: JsonSchema = { ...schema, type: [...types, "null"] };
    // Có enum mà quên null trong enum thì giá trị null vẫn bị enum chặn, dù type đã cho phép.
    if (schema.enum && !schema.enum.includes(null)) result.enum = [...schema.enum, null];
    return result;
}

export function toStrictJsonSchema(schema: Schema): JsonSchema {
    let result: JsonSchema;

    if (schema.anyOf && schema.anyOf.length > 0) {
        result = { anyOf: schema.anyOf.map(toStrictJsonSchema) };
    } else {
        const type = jsonType(schema);
        result = type ? { type } : {};

        if (schema.enum && schema.enum.length > 0) result.enum = [...schema.enum];

        if (type === "object") {
            const properties: Record<string, JsonSchema> = {};
            const required = new Set(schema.required ?? []);
            for (const [name, child] of Object.entries(schema.properties ?? {})) {
                const converted = toStrictJsonSchema(child);
                // Ngoài `required` của Google = "có thể thiếu" → strict chỉ diễn đạt được bằng null.
                properties[name] = required.has(name) ? converted : withNull(converted);
            }
            result.properties = properties;
            result.required = Object.keys(properties);
            result.additionalProperties = false;
        }

        if (type === "array" && schema.items) result.items = toStrictJsonSchema(schema.items);
    }

    if (schema.description) result.description = schema.description;
    return schema.nullable ? withNull(result) : result;
}

/**
 * Gỡ các giá trị null mà CHỈ bản strict cho phép: trường nằm ngoài `required` của Google và không
 * `nullable`. Trường `nullable` thật thì null là giá trị hợp lệ, giữ nguyên.
 */
export function stripAddedNulls(value: unknown, schema: Schema): unknown {
    if (Array.isArray(value)) {
        return schema.items ? value.map((item) => stripAddedNulls(item, schema.items as Schema)) : value;
    }
    if (value === null || typeof value !== "object" || !schema.properties) return value;

    const required = new Set(schema.required ?? []);
    const result: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
        const childSchema = schema.properties[name];
        if (!childSchema) {
            result[name] = child;
            continue;
        }
        if (child === null && !required.has(name) && !childSchema.nullable) continue;
        result[name] = stripAddedNulls(child, childSchema);
    }
    return result;
}
