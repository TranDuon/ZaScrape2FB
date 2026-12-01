import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Thứ tự dùng nhà cung cấp LLM: Gemini MIỄN PHÍ → Groq → Cloudflare → Gemini TRẢ PHÍ.
 *
 * Sai ở đây không bật ra lỗi nào — job vẫn chạy, chỉ là chạy bằng tiền: đảo thứ tự, hoặc nhảy
 * sang key trả phí vì một lần 503, là tiêu tiền cho việc lẽ ra miễn phí. Nhánh chuyển bên lại chỉ
 * chạy khi hạn ngạch thật sự cạn, nên không test thì không ai thấy nó hỏng.
 *
 * `@google/genai` và `fetch` (Groq/Cloudflare) đều được mock: mỗi lời gọi ghi lại `bên:model`,
 * phản hồi do từng test quyết định.
 */
const mockEnv = {
    GEMINI_FREE_API_KEY: "free-key",
    GEMINI_API_KEY: "paid-key",
    GROQ_API_KEY: "",
    GROQ_MODEL: "openai/gpt-oss-120b",
    CLOUDFLARE_ACCOUNT_ID: "",
    CLOUDFLARE_API_TOKEN: "",
    CLOUDFLARE_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ALT_LLM_TASKS: ["extract", "compose"] as Array<"extract" | "compose">,
    TZ: "Asia/Ho_Chi_Minh",
};

type Responder = (who: string, model: string) => unknown;
let respond: Responder;
const calls: string[] = [];

vi.mock("@google/genai", () => ({
    GoogleGenAI: class {
        private readonly apiKey: string;
        constructor(options: { apiKey: string }) {
            this.apiKey = options.apiKey;
        }
        models = {
            generateContent: async ({ model }: { model: string }) => {
                calls.push(`${this.apiKey}:${model}`);
                const result = respond(this.apiKey, model);
                if (result instanceof Error) throw result;
                return result;
            },
        };
    },
}));
vi.mock("../../src/config/env.js", () => ({ env: mockEnv }));
vi.mock("../../src/utils/logger.js", () => {
    const noop = () => undefined;
    return { childLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});
vi.mock("../../src/utils/delay.js", () => ({ backoffDelay: () => 0, sleep: async () => undefined }));

/** Phản hồi HTTP giả cho Groq/Cloudflare. */
const http = (status: number, body: unknown) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const chatOk = (content = '{"ok":true}') =>
    http(200, {
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 } },
    });

const fetchMock = vi.fn(async (url: string, init: { body: string }) => {
    const who = url.includes("groq") ? "groq" : "cloudflare";
    const model = (JSON.parse(init.body) as { model: string }).model;
    calls.push(`${who}:${model}`);
    const result = respond(who, model);
    if (result instanceof Error) throw result;
    return result as Response;
});

class ApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

const dailyQuota = () =>
    new ApiError(429, `got status: 429. {"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}`);
const overloaded = () => new ApiError(503, "got status: 503. The model is overloaded");
const ok = (thoughts = 0) => ({
    text: '{"ok":true}',
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: thoughts },
});

const PRIMARY = "gemini-3.5-flash";
const FALLBACK = "gemini-3.5-flash-lite";
const GROQ = "groq:openai/gpt-oss-120b";
const CF = "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast";

// Trạng thái hết hạn ngạch nằm ở cấp module — nạp lại module cho mỗi test để chúng độc lập.
async function loadClient() {
    vi.resetModules();
    return import("../../src/llm/geminiClient.js");
}

type Client = Awaited<ReturnType<typeof loadClient>>;

const call = (
    generateJson: Client["generateJson"],
    extra: { task?: "extract" | "compose"; images?: boolean } = {},
) =>
    generateJson({
        model: PRIMARY,
        task: extra.task ?? "extract",
        systemInstruction: "x",
        prompt: "y",
        images: extra.images ? [{ mimeType: "image/jpeg", data: "AAAA" }] : undefined,
        responseSchema: { type: "OBJECT" as never, properties: { ok: { type: "BOOLEAN" as never } }, required: ["ok"] },
    });

/** Bật Groq + Cloudflare cho các test về bên thứ ba. */
function enableAltProviders() {
    mockEnv.GROQ_API_KEY = "groq-key";
    mockEnv.CLOUDFLARE_ACCOUNT_ID = "acc";
    mockEnv.CLOUDFLARE_API_TOKEN = "cf-token";
}

beforeEach(() => {
    calls.length = 0;
    mockEnv.GEMINI_FREE_API_KEY = "free-key";
    mockEnv.GEMINI_API_KEY = "paid-key";
    mockEnv.GROQ_API_KEY = "";
    mockEnv.CLOUDFLARE_ACCOUNT_ID = "";
    mockEnv.CLOUDFLARE_API_TOKEN = "";
    mockEnv.ALT_LLM_TASKS = ["extract", "compose"];
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("geminiClient — key Gemini miễn phí trước, key trả phí sau", () => {
    it("key miễn phí còn hạn ngạch thì key trả phí không bị đụng tới", async () => {
        const { generateJson } = await loadClient();
        respond = () => ok();

        await call(generateJson);

        expect(calls).toEqual([`free-key:${PRIMARY}`]);
    });

    it("dùng hết CẢ HAI model của key miễn phí rồi mới sang key trả phí", async () => {
        const { generateJson } = await loadClient();
        respond = (key) => (key === "free-key" ? dailyQuota() : ok());

        const result = await call(generateJson);

        expect(result.raw).toBe('{"ok":true}');
        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, `paid-key:${PRIMARY}`]);
    });

    it("nhớ key miễn phí đã hết: lần gọi sau đi thẳng key trả phí, không phí thêm lượt 429", async () => {
        const { generateJson } = await loadClient();
        respond = (key) => (key === "free-key" ? dailyQuota() : ok());
        await call(generateJson);
        calls.length = 0;

        await call(generateJson);

        expect(calls).toEqual([`paid-key:${PRIMARY}`]);
    });

    it("model quá tải (503) chỉ đổi model trên CÙNG key miễn phí, không nhảy sang key trả phí", async () => {
        const { generateJson } = await loadClient();
        respond = (key, model) => (key === "free-key" && model === PRIMARY ? overloaded() : ok());

        await call(generateJson);

        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${PRIMARY}`, `free-key:${FALLBACK}`]);
        expect(calls.some((c) => c.startsWith("paid-key"))).toBe(false);
    });

    it("cả hai model miễn phí cùng quá tải: thử lại trên key miễn phí rồi hỏng, KHÔNG trả tiền", async () => {
        const { generateJson } = await loadClient();
        respond = (key) => (key === "free-key" ? overloaded() : ok());

        await expect(call(generateJson)).rejects.toThrow();
        expect(calls.some((c) => c.startsWith("paid-key"))).toBe(false);
    });

    it("key miễn phí hỏng (API_KEY_INVALID) thì sang key trả phí thay vì làm hỏng job", async () => {
        const { generateJson } = await loadClient();
        respond = (key) => (key === "free-key" ? new ApiError(400, "API key not valid. API_KEY_INVALID") : ok());

        await call(generateJson);

        expect(calls).toEqual([`free-key:${PRIMARY}`, `paid-key:${PRIMARY}`]);
    });

    it("chỉ có key trả phí thì vẫn chạy như trước: model chính, hết ngày thì model dự phòng", async () => {
        mockEnv.GEMINI_FREE_API_KEY = "";
        const { generateJson } = await loadClient();
        respond = (_key, model) => (model === PRIMARY ? dailyQuota() : ok());

        await call(generateJson);

        expect(calls).toEqual([`paid-key:${PRIMARY}`, `paid-key:${FALLBACK}`]);
    });

    it("mọi key và model đều hết ngày thì báo lỗi, không lặp vô tận", async () => {
        const { generateJson } = await loadClient();
        respond = () => dailyQuota();

        await expect(call(generateJson)).rejects.toThrow();
        expect(calls).toHaveLength(4);
    });

    it("báo cả token suy nghĩ — phần bị tính tiền mà output_tokens không gồm", async () => {
        const { generateJson } = await loadClient();
        respond = () => ok(344);

        const result = await call(generateJson);

        expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 5, thinking_tokens: 344 });
        expect(result.provider).toBe("gemini-free");
        expect(result.model_used).toBe(`gemini-free:${PRIMARY}`);
    });
});

describe("geminiClient — Groq và Cloudflare chen giữa Gemini miễn phí và trả phí", () => {
    it("thứ tự đầy đủ: Gemini miễn phí (2 model) → Groq → Cloudflare → Gemini trả phí", async () => {
        enableAltProviders();
        const { generateJson } = await loadClient();
        respond = (who) =>
            who === "free-key" ? dailyQuota() : who === "paid-key" ? ok() : http(429, "Rate limit reached: tokens per day (TPD)");

        await call(generateJson);

        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, GROQ, CF, `paid-key:${PRIMARY}`]);
    });

    it("Groq trả lời được thì Cloudflare và key trả phí không bị đụng tới; usage tách token suy luận", async () => {
        enableAltProviders();
        const { generateJson } = await loadClient();
        respond = (who) => (who === "free-key" ? dailyQuota() : chatOk());

        const result = await call(generateJson);

        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, GROQ]);
        expect(result.provider).toBe("groq");
        expect(result.model_used).toBe(GROQ);
        expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 20, thinking_tokens: 30 });
    });

    it("Groq từ chối request (413 quá lớn) thì sang Cloudflare cho lần này, không đánh dấu hết hạn ngạch", async () => {
        enableAltProviders();
        const { generateJson } = await loadClient();
        respond = (who) => (who === "free-key" ? dailyQuota() : who === "groq" ? http(413, "Request too large") : chatOk());
        await call(generateJson);
        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, GROQ, CF]);

        // Lần sau Groq vẫn được thử lại — request nhỏ hơn có thể qua.
        calls.length = 0;
        respond = (who) => (who === "free-key" ? dailyQuota() : chatOk());
        await call(generateJson);
        expect(calls).toEqual([GROQ]);
    });

    it("Groq quá tải lặp lại thì sang Cloudflare (miễn phí), không sang key trả phí", async () => {
        enableAltProviders();
        const { generateJson } = await loadClient();
        respond = (who) =>
            who === "free-key" ? dailyQuota() : who === "groq" ? http(503, "over capacity") : chatOk();

        await call(generateJson);

        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, GROQ, GROQ, CF]);
    });

    it("Cloudflare trả JSON bọc markdown vẫn đọc được; JSON hỏng thì chuyển sang key trả phí", async () => {
        enableAltProviders();
        mockEnv.GROQ_API_KEY = "";
        const { generateJson } = await loadClient();
        respond = (who) => (who === "free-key" ? dailyQuota() : who === "cloudflare" ? chatOk('```json\n{"ok":true}\n```') : ok());
        const fenced = await call(generateJson);
        expect(fenced.raw).toBe('{"ok":true}');

        calls.length = 0;
        respond = (who) => (who === "free-key" ? dailyQuota() : who === "cloudflare" ? chatOk("không phải json") : ok());
        await call(generateJson);
        expect(calls).toEqual([CF, `paid-key:${PRIMARY}`]);
    });

    it("Cloudflare luôn được gửi max_tokens tường minh — mặc định 256 của nó cắt cụt JSON", async () => {
        enableAltProviders();
        mockEnv.GROQ_API_KEY = "";
        const { generateJson } = await loadClient();
        // Đúng hình dạng phản hồi gặp thật ngày 19/10/2026: JSON dừng giữa chừng, finish_reason=length.
        respond = (who) =>
            who === "free-key"
                ? dailyQuota()
                : who === "cloudflare"
                  ? http(200, { choices: [{ message: { content: '{"items": [{"index": 1, "district": "Bắc Từ Liêm",' }, finish_reason: "length" }] })
                  : ok();

        await call(generateJson);

        const cfCall = fetchMock.mock.calls.find(([url]) => String(url).includes("cloudflare"));
        expect((JSON.parse((cfCall?.[1] as { body: string }).body) as { max_tokens?: number }).max_tokens).toBeGreaterThan(256);
        // Bị cắt cụt thì chuyển bên cho lần này, không làm hỏng job.
        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, CF, `paid-key:${PRIMARY}`]);
    });

    it("phát sự kiện usage (bên, tác vụ, số tin) và chỉ báo 'exhausted' khi CẢ BÊN cạn, kèm bên kế tiếp", async () => {
        enableAltProviders();
        const { generateJson, setLlmEventSink } = await loadClient();
        const events: Array<Record<string, unknown>> = [];
        setLlmEventSink((event) => events.push(event as unknown as Record<string, unknown>));
        respond = (who) => (who === "free-key" ? dailyQuota() : chatOk());

        await generateJson({
            model: PRIMARY,
            task: "compose",
            items: 3,
            systemInstruction: "x",
            prompt: "y",
            responseSchema: { type: "OBJECT" as never, properties: { ok: { type: "BOOLEAN" as never } }, required: ["ok"] },
        });

        // Gemini miễn phí hết flash nhưng còn flash-lite → chưa báo; hết cả hai → báo MỘT lần.
        const exhausted = events.filter((e) => e.type === "exhausted");
        expect(exhausted).toHaveLength(1);
        expect(exhausted[0]).toMatchObject({
            provider: "gemini-free",
            reason: "daily",
            next: { provider: "groq", model: "openai/gpt-oss-120b" },
        });
        expect(events.filter((e) => e.type === "usage")).toEqual([
            {
                type: "usage",
                provider: "groq",
                model: "openai/gpt-oss-120b",
                task: "compose",
                items: 3,
                usage: { input_tokens: 10, output_tokens: 20, thinking_tokens: 30 },
            },
        ]);
    });

    it("request có ẢNH bỏ qua Groq/Cloudflare (không đọc ảnh), đi thẳng tới Gemini trả phí", async () => {
        enableAltProviders();
        const { generateJson } = await loadClient();
        respond = (who) => (who === "free-key" ? dailyQuota() : ok());

        await call(generateJson, { images: true });

        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, `paid-key:${PRIMARY}`]);
    });

    it("ALT_LLM_TASKS không có compose thì bước soạn bài không bao giờ tới Groq/Cloudflare", async () => {
        enableAltProviders();
        mockEnv.ALT_LLM_TASKS = ["extract"];
        const { generateJson } = await loadClient();
        respond = (who) => (who === "free-key" ? dailyQuota() : who === "paid-key" ? ok() : chatOk());

        await call(generateJson, { task: "compose" });

        expect(calls).toEqual([`free-key:${PRIMARY}`, `free-key:${FALLBACK}`, `paid-key:${PRIMARY}`]);
    });

    it("gửi cho Groq đúng JSON Schema strict sinh từ schema Google", async () => {
        enableAltProviders();
        const { generateJson } = await loadClient();
        respond = (who) => (who === "free-key" ? dailyQuota() : chatOk());

        await call(generateJson);

        const groqCall = fetchMock.mock.calls.find(([url]) => String(url).includes("groq"));
        const body = JSON.parse((groqCall?.[1] as { body: string }).body) as {
            response_format: { json_schema: { strict: boolean; schema: unknown } };
        };
        expect(body.response_format.json_schema.strict).toBe(true);
        expect(body.response_format.json_schema.schema).toEqual({
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
        });
    });
});
