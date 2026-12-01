import type { Schema } from "@google/genai";
import { stripAddedNulls, toStrictJsonSchema } from "./jsonSchema.js";

/**
 * Gọi một nhà cung cấp có API dạng OpenAI `/chat/completions` (Groq, Cloudflare Workers AI…) và
 * trả về chuỗi JSON thô — cùng hợp đồng với nhánh Gemini trong `geminiClient.generateJson`, để
 * extractor/composer không cần biết request thực sự đi đâu.
 *
 * Dùng `fetch` trần thay vì SDK `openai`: chỉ cần đúng một endpoint, và mỗi bên lệch chuẩn một
 * chút (Cloudflare không bảo đảm schema, Groq có strict) — mấy dòng fetch dễ chỉnh hơn một
 * dependency nữa.
 */

export interface OpenAiCompatConfig {
    /** Tên ngắn dùng trong log và trong khoá đánh dấu hết hạn ngạch. */
    id: string;
    baseUrl: string;
    apiKey: string;
    model: string;
    /**
     * true = `strict: true` (Groq gpt-oss: bảo đảm khớp schema). false = chỉ "JSON mode" không
     * bảo đảm (Cloudflare): schema vẫn được gửi, kèm nhắc lại trong system prompt cho chắc.
     */
    strict: boolean;
    /**
     * Trần token đầu ra, gửi TƯỜNG MINH. Không gửi thì mỗi bên tự chọn mặc định — Cloudflare Workers
     * AI mặc định chỉ 256 token, cắt cụt một lô trích xuất ngay giữa chuỗi JSON (gặp thật ngày
     * 19/10/2026: dừng ở `"district": "Bắc Từ Liêm",`). Groq thì mặc định đủ lớn, để null.
     */
    maxOutputTokens: number | null;
    /** Mốc hạn ngạch ngày được cấp lại, dùng khi bên này không gửi `retry-after`. */
    quotaResetMs: () => number;
}

export interface OpenAiCompatRequest {
    systemInstruction: string;
    text: string;
    responseSchema: Schema;
    temperature: number;
}

export interface OpenAiCompatResult {
    raw: string;
    usage: { input_tokens: number | null; output_tokens: number | null; thinking_tokens: number | null };
}

/**
 * Lỗi HTTP từ một nhà cung cấp OpenAI-compatible, đã phân loại sẵn để vòng thử lại trong
 * `generateJson` quyết định: chờ rồi thử lại, hay bỏ sang bên kế tiếp.
 */
export class ProviderHttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
        /** Từ header `retry-after`, nếu có. */
        readonly retryAfterMs: number | null,
        /** 429 vì hết hạn ngạch NGÀY (chờ vài giây vô ích), không phải chạm trần theo phút. */
        readonly dailyQuota: boolean,
    ) {
        super(message);
        this.name = "ProviderHttpError";
    }
}

/** Retry-after dài hơn mức này thì coi như hết hạn ngạch ngày — không ngồi chờ, chuyển bên. */
const DAILY_RETRY_AFTER_MS = 10 * 60_000;

const REQUEST_TIMEOUT_MS = 120_000;

function parseRetryAfter(header: string | null): number | null {
    if (!header) return null;
    const seconds = Number(header);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

/** Bỏ khối ```json … ``` nếu model lỡ bọc kết quả trong markdown (hay gặp ở JSON mode không strict). */
function stripCodeFence(content: string): string {
    const match = content.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return match ? (match[1] ?? "") : content.trim();
}

export async function callOpenAiCompat(
    config: OpenAiCompatConfig,
    request: OpenAiCompatRequest,
    fetchImpl: typeof fetch = fetch,
): Promise<OpenAiCompatResult> {
    const schema = toStrictJsonSchema(request.responseSchema);
    const systemContent = config.strict
        ? request.systemInstruction
        : `${request.systemInstruction}\n\nCHỈ trả về MỘT đối tượng JSON đúng JSON Schema dưới đây, ` +
          `không kèm bất kỳ chữ nào khác, không bọc trong markdown:\n${JSON.stringify(schema)}`;

    const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
            model: config.model,
            messages: [
                { role: "system", content: systemContent },
                { role: "user", content: request.text },
            ],
            temperature: request.temperature,
            ...(config.maxOutputTokens !== null ? { max_tokens: config.maxOutputTokens } : {}),
            response_format: {
                type: "json_schema",
                json_schema: config.strict ? { name: "ket_qua", strict: true, schema } : { name: "ket_qua", schema },
            },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
        const body = (await response.text().catch(() => "")).slice(0, 800);
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        const dailyQuota =
            response.status === 429 &&
            (/per day|\bTPD\b|\bRPD\b|daily|neuron/i.test(body) ||
                (retryAfterMs !== null && retryAfterMs > DAILY_RETRY_AFTER_MS));
        throw new ProviderHttpError(
            response.status,
            `${config.id} trả HTTP ${response.status}: ${body}`,
            retryAfterMs,
            dailyQuota,
        );
    }

    const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
        usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            completion_tokens_details?: { reasoning_tokens?: number };
        };
    };

    const content = data.choices?.[0]?.message?.content;
    if (!content || content.trim().length === 0) {
        // Status null ở nơi gọi = lỗi tạm thời, thử lại — giống nhánh Gemini trả rỗng.
        throw new Error(`${config.id} trả về nội dung rỗng`);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(stripCodeFence(content));
    } catch {
        // 422 = "model trả sai": không thử lại cùng bên (sẽ sai tiếp), chuyển bên kế tiếp. Cắt cụt
        // vì chạm trần token được nói rõ riêng — cách sửa khác hẳn (tăng trần / giảm cỡ lô).
        const truncated = data.choices?.[0]?.finish_reason === "length";
        throw new ProviderHttpError(
            422,
            truncated
                ? `${config.id} trả về JSON bị CẮT CỤT vì chạm trần token đầu ra (max_tokens=${config.maxOutputTokens ?? "mặc định"}, ` +
                      `${content.length} ký tự) — tăng trần hoặc giảm EXTRACTION_BATCH_SIZE/COMPOSE_BATCH_SIZE`
                : `${config.id} trả về JSON không hợp lệ: ${content.slice(0, 300)}`,
            null,
            false,
        );
    }

    // completion_tokens của chuẩn OpenAI GỒM cả token suy luận; tách ra cho cùng nghĩa với nhánh
    // Gemini, nơi output_tokens chỉ là phần chữ thật.
    const reasoning = data.usage?.completion_tokens_details?.reasoning_tokens ?? null;
    const completion = data.usage?.completion_tokens ?? null;
    return {
        raw: JSON.stringify(stripAddedNulls(parsed, request.responseSchema)),
        usage: {
            input_tokens: data.usage?.prompt_tokens ?? null,
            output_tokens: completion !== null && reasoning !== null ? completion - reasoning : completion,
            thinking_tokens: reasoning,
        },
    };
}
