import { dailyMetrics } from "../db/collections.js";
import type { LlmProviderDayUsage } from "../models/dailyMetrics.model.js";
import { sendNotification } from "../notifier/telegramBot.js";
import { childLogger } from "../utils/logger.js";
import { businessDateKey, businessDayStart, formatBusinessTime } from "../utils/time.js";
import { setLlmEventSink, type LlmEvent, type LlmProviderId } from "./geminiClient.js";

const log = childLogger("llm:usage");

/**
 * Theo dõi chi tiêu LLM theo từng bên: cộng dồn token + "token đó làm được gì" (số tin trích xuất,
 * số phòng soạn bài) vào `daily_metrics.llm.<bên>`, và báo Telegram khi một bên hết hạn mức.
 *
 * Báo lúc HẾT HẠN MỨC là lúc đáng biết nhất: đó là khi agent chuyển sang bên kế tiếp — và nếu bên
 * kế tiếp là Gemini trả phí thì từ giờ bắt đầu tốn tiền. Kèm số liệu của cả ngày để thấy hạn mức
 * vừa cạn đã đổi được bao nhiêu việc.
 *
 * Số liệu tính theo ngày giờ VN, trong khi mỗi bên cấp lại hạn mức theo mốc riêng (Gemini: nửa đêm
 * Thái Bình Dương ≈ 14–15h VN; Cloudflare: 7h VN). Tin nhắn nói rõ điều đó thay vì giả vờ khớp.
 */

const PROVIDER_LABEL: Record<LlmProviderId, string> = {
    "gemini-free": "Gemini miễn phí",
    groq: "Groq",
    cloudflare: "Cloudflare",
    "gemini-paid": "Gemini TRẢ PHÍ",
};

/** Thứ tự hiển thị = thứ tự ưu tiên khi gọi. */
const PROVIDER_ORDER: LlmProviderId[] = ["gemini-free", "groq", "cloudflare", "gemini-paid"];

/**
 * Bên nào đã báo, báo tới khi nào thì im. `exhaustedUntil` trong geminiClient đã khiến mỗi bên chỉ
 * cạn MỘT lần mỗi kỳ hạn mức, nhưng hai job chạy song song (trích xuất + soạn bài) có thể cùng gặp
 * 429 trước khi bên kia kịp đánh dấu — cái này chặn tin nhắn trùng. Nằm trong bộ nhớ: khởi động lại
 * agent có thể báo lại một lần, chấp nhận được.
 */
const notifiedUntil = new Map<string, number>();

/** Ghi tuần tự: thông báo hết hạn mức đọc số liệu ngay sau các lượt ghi usage trước nó. */
let queue: Promise<void> = Promise.resolve();

export function startLlmUsageTracking(): void {
    setLlmEventSink((event) => {
        queue = queue.then(() => handle(event)).catch((error: unknown) => {
            log.warn({ err: error, event: event.type }, "Không ghi/báo được chi tiêu LLM");
        });
    });
}

async function handle(event: LlmEvent): Promise<void> {
    if (event.type === "usage") {
        await recordUsage(event);
        return;
    }
    await notifyExhausted(event);
}

async function recordUsage(event: Extract<LlmEvent, { type: "usage" }>): Promise<void> {
    const prefix = `llm.${event.provider}`;
    await dailyMetrics().updateOne(
        { _id: businessDateKey() },
        {
            $inc: {
                [`${prefix}.calls`]: 1,
                [`${prefix}.input_tokens`]: event.usage.input_tokens ?? 0,
                [`${prefix}.output_tokens`]: event.usage.output_tokens ?? 0,
                [`${prefix}.thinking_tokens`]: event.usage.thinking_tokens ?? 0,
                [`${prefix}.${event.task}_items`]: event.items,
            },
            $set: { updated_at: new Date() },
        },
        { upsert: true },
    );
}

/** Chi tiêu LLM hôm nay (giờ VN) theo từng bên — cho thông báo và lệnh `/llm`. */
export async function todayLlmUsage(): Promise<Partial<Record<LlmProviderId, LlmProviderDayUsage>>> {
    const doc = await dailyMetrics().findOne({ _id: businessDateKey() });
    return (doc?.llm ?? {}) as Partial<Record<LlmProviderId, LlmProviderDayUsage>>;
}

const n = (value: number | undefined): string => (value ?? 0).toLocaleString("vi-VN");

/** Một dòng cho một bên: token tiêu → việc làm được. */
function usageLine(provider: LlmProviderId, usage: LlmProviderDayUsage): string {
    const done: string[] = [];
    if (usage.extract_items) done.push(`trích xuất ${n(usage.extract_items)} tin`);
    if (usage.compose_items) done.push(`soạn bài ${n(usage.compose_items)} phòng`);
    const total = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.thinking_tokens ?? 0);
    return (
        `• ${PROVIDER_LABEL[provider]}: ${n(usage.calls)} lượt gọi, ${n(total)} token ` +
        `(vào ${n(usage.input_tokens)} · ra ${n(usage.output_tokens)} · suy nghĩ ${n(usage.thinking_tokens)})\n` +
        `   → ${done.length > 0 ? done.join(", ") : "chưa làm được việc nào"}`
    );
}

export function formatUsageSummary(usage: Partial<Record<LlmProviderId, LlmProviderDayUsage>>): string {
    const lines = PROVIDER_ORDER.filter((provider) => usage[provider]).map((provider) =>
        usageLine(provider, usage[provider] as LlmProviderDayUsage),
    );
    if (lines.length === 0) return "• Chưa có lượt gọi nào";
    return lines.join("\n");
}

/** Tổng token (vào + ra + suy nghĩ) của mọi bên — dòng tóm tắt trong báo cáo ngày. */
export function totalTokens(usage: Partial<Record<LlmProviderId, LlmProviderDayUsage>>): number {
    return Object.values(usage).reduce(
        (sum, day) => sum + (day?.input_tokens ?? 0) + (day?.output_tokens ?? 0) + (day?.thinking_tokens ?? 0),
        0,
    );
}

/**
 * Hết hạn mức có đáng báo Telegram không. Một bên MIỄN PHÍ cạn rồi chuyển sang bên miễn phí khác là
 * chuyện thường ngày (Gemini free chỉ 20 lượt/ngày/model) — không có gì phải làm, chỉ ghi log và hiện
 * trong báo cáo cuối ngày. Chỉ báo khi cần biết ngay: bắt đầu tốn tiền, không còn bên nào, hết credit
 * hoặc key hỏng (hai thứ sau phải sửa tay). Từ 2026-12-01.
 */
export function exhaustionNeedsAlert(event: Extract<LlmEvent, { type: "exhausted" }>): boolean {
    if (event.reason !== "daily") return true;
    return event.next === null || event.next.provider === "gemini-paid";
}

function headline(event: Extract<LlmEvent, { type: "exhausted" }>): string {
    const name = PROVIDER_LABEL[event.provider];
    switch (event.reason) {
        case "daily":
            return `⚠️ LLM: ${name} đã HẾT HẠN MỨC NGÀY`;
        case "credits":
            return `⛔ LLM: ${name} đã HẾT CREDIT trả trước — nạp tại https://ai.studio/projects`;
        case "key":
            return `⛔ LLM: API key ${name} không dùng được (sai hoặc bị thu hồi) — kiểm tra .env`;
    }
}

function nextLine(event: Extract<LlmEvent, { type: "exhausted" }>): string {
    if (!event.next) {
        return "⛔ Không còn bên nào dùng được — job trích xuất/soạn bài sẽ hỏng và tự thử lại sau.";
    }
    const target = `${PROVIDER_LABEL[event.next.provider]} (${event.next.model})`;
    return event.next.provider === "gemini-paid"
        ? `💸 Tiếp theo: ${target} — từ giờ bắt đầu TỐN TIỀN.`
        : `➡️ Tiếp theo: ${target}`;
}

async function notifyExhausted(event: Extract<LlmEvent, { type: "exhausted" }>): Promise<void> {
    if (!exhaustionNeedsAlert(event)) {
        log.info(
            { provider: event.provider, model: event.model, next: event.next?.provider ?? null },
            "Một bên LLM miễn phí hết hạn mức ngày — chuyển bên kế tiếp (không báo Telegram)",
        );
        return;
    }

    const key = `${event.provider}:${event.reason}`;
    if (Date.now() < (notifiedUntil.get(key) ?? 0)) return;
    // Hết credit không tự hồi — im tới hết ngày VN rồi nhắc lại nếu vẫn còn hết.
    const tomorrow = businessDayStart().getTime() + 24 * 60 * 60_000;
    notifiedUntil.set(key, event.resetAt?.getTime() ?? tomorrow);

    const usage = await todayLlmUsage();
    const lines = [
        headline(event),
        `Model: ${event.model}` + (event.resetAt ? ` · dùng lại từ ${formatBusinessTime(event.resetAt)}` : ""),
        nextLine(event),
        "",
        "📊 Hôm nay (từ 0h giờ VN), token đã tiêu và việc làm được:",
        formatUsageSummary(usage),
    ];
    await sendNotification(lines.join("\n"));
}
