import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Theo dõi chi tiêu LLM: cộng dồn vào daily_metrics và tin Telegram khi một bên hết hạn mức.
 *
 * Tin nhắn này là thứ duy nhất cho người dùng biết agent vừa bắt đầu TỐN TIỀN (rơi xuống Gemini trả
 * phí), nên phải nói đúng bên kế tiếp, kèm token đã tiêu và việc làm được — và không được gửi trùng
 * khi trích xuất + soạn bài cùng gặp 429 một lúc.
 */
type Sink = (event: unknown) => void;
let sink: Sink | null = null;
const sent: string[] = [];
const updates: Array<{ filter: unknown; update: Record<string, Record<string, unknown>> }> = [];
let storedDoc: Record<string, unknown> | null = null;

vi.mock("../../src/llm/geminiClient.js", () => ({
    setLlmEventSink: (fn: Sink) => {
        sink = fn;
    },
}));
vi.mock("../../src/db/collections.js", () => ({
    dailyMetrics: () => ({
        updateOne: async (filter: unknown, update: Record<string, Record<string, unknown>>) => {
            updates.push({ filter, update });
        },
        findOne: async () => storedDoc,
    }),
}));
vi.mock("../../src/notifier/telegramBot.js", () => ({
    sendNotification: async (text: string) => {
        sent.push(text);
    },
}));
vi.mock("../../src/utils/logger.js", () => {
    const noop = () => undefined;
    return { childLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

async function load() {
    vi.resetModules();
    sink = null;
    const module = await import("../../src/llm/llmUsage.js");
    module.startLlmUsageTracking();
    return module;
}

/** Sink xử lý tuần tự qua một hàng đợi promise — chờ nó chạy hết. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

const exhausted = (overrides: Record<string, unknown> = {}) => ({
    type: "exhausted",
    provider: "gemini-free",
    model: "gemini-3.5-flash-lite",
    reason: "daily",
    resetAt: new Date(Date.now() + 3600_000),
    next: { provider: "groq", model: "openai/gpt-oss-120b" },
    ...overrides,
});

beforeEach(() => {
    sent.length = 0;
    updates.length = 0;
    storedDoc = {
        llm: {
            "gemini-free": {
                calls: 12,
                input_tokens: 20000,
                output_tokens: 9000,
                thinking_tokens: 15000,
                extract_items: 40,
                compose_items: 18,
            },
        },
    };
});

describe("llmUsage", () => {
    it("cộng dồn token và số việc làm được vào daily_metrics.llm.<bên>", async () => {
        await load();
        sink?.({
            type: "usage",
            provider: "groq",
            model: "openai/gpt-oss-120b",
            task: "extract",
            items: 5,
            usage: { input_tokens: 100, output_tokens: 40, thinking_tokens: null },
        });
        await flush();

        expect(updates[0]?.update.$inc).toEqual({
            "llm.groq.calls": 1,
            "llm.groq.input_tokens": 100,
            "llm.groq.output_tokens": 40,
            "llm.groq.thinking_tokens": 0,
            "llm.groq.extract_items": 5,
        });
    });

    it("bên miễn phí hết hạn mức rồi chuyển sang bên miễn phí khác: KHÔNG báo (chuyện thường ngày)", async () => {
        await load();
        sink?.(exhausted());
        await flush();

        expect(sent).toHaveLength(0);
    });

    it("báo Telegram khi sắp tốn tiền: bên kế tiếp + token đã tiêu + việc làm được", async () => {
        await load();
        sink?.(exhausted({ next: { provider: "gemini-paid", model: "gemini-3.5-flash" } }));
        await flush();

        expect(sent).toHaveLength(1);
        const text = sent[0] as string;
        expect(text).toContain("Gemini miễn phí đã HẾT HẠN MỨC NGÀY");
        expect(text).toContain("Gemini TRẢ PHÍ (gemini-3.5-flash)");
        expect(text).toContain("12 lượt gọi");
        expect(text).toContain("44.000 token");
        expect(text).toContain("trích xuất 40 tin, soạn bài 18 phòng");
    });

    it("rơi xuống Gemini trả phí thì nói thẳng là bắt đầu tốn tiền; hết sạch thì nói job sẽ hỏng", async () => {
        await load();
        sink?.(exhausted({ provider: "cloudflare", next: { provider: "gemini-paid", model: "gemini-3.5-flash" } }));
        sink?.(exhausted({ provider: "gemini-paid", next: null }));
        await flush();

        expect(sent[0]).toContain("TỐN TIỀN");
        expect(sent[1]).toContain("Không còn bên nào");
    });

    it("key hỏng / hết credit luôn báo, kể cả khi còn bên miễn phí phía sau", async () => {
        await load();
        sink?.(exhausted({ reason: "key", resetAt: null }));
        sink?.(exhausted({ provider: "groq", reason: "credits", resetAt: null }));
        await flush();

        expect(sent).toHaveLength(2);
    });

    it("không gửi trùng khi hai job cùng gặp hết hạn mức trong một kỳ", async () => {
        await load();
        sink?.(exhausted({ next: null }));
        sink?.(exhausted({ next: null }));
        await flush();

        expect(sent).toHaveLength(1);
    });
});
