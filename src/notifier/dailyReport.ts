import cron, { type ScheduledTask } from "node-cron";
import { APP_STATE_ID } from "../config/constants.js";
import { env } from "../config/env.js";
import { appState, dailyMetrics } from "../db/collections.js";
import type { LlmProviderId } from "../llm/geminiClient.js";
import { formatUsageSummary, totalTokens } from "../llm/llmUsage.js";
import type { AppStateDoc } from "../models/appState.model.js";
import type { DailyMetricsDoc, LlmProviderDayUsage } from "../models/dailyMetrics.model.js";
import { childLogger } from "../utils/logger.js";
import { businessDateKey, businessDayStart, formatBusinessTime } from "../utils/time.js";

const log = childLogger("notifier:daily-report");

/**
 * Báo cáo tổng hợp MỘT lần mỗi ngày — thay cho các thông báo từng sự kiện (từng tin trích xuất,
 * từng bài đăng, mỗi lần khởi động, mỗi lần một bên LLM miễn phí hết hạn mức). Từ 2026-12-01.
 *
 * Báo từng sự kiện làm kênh Telegram ngập tới mức người dùng không đọc nữa — và chính vì thế mà
 * cầu dao Facebook ngắt từ 25/11 suốt 6 ngày không ai để ý. Báo cáo ngày luôn kèm trạng thái cầu
 * dao, nên một hệ thống đã ngừng đăng không thể im lặng quá một ngày.
 *
 * Mọi số liệu đọc từ `daily_metrics` (không TTL), không tính lại từ post_jobs/post_history.
 */

export type NotifyFn = (message: string) => Promise<void> | void;

const DAY_MS = 24 * 60 * 60_000;
/** Chờ sau khởi động rồi mới bù báo cáo — để Telegram/Mongo kịp sẵn sàng. */
const STARTUP_CATCH_UP_DELAY_MS = 90_000;

let task: ScheduledTask | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let running = false;

const n = (value: number | undefined): string => (value ?? 0).toLocaleString("vi-VN");

/** "2026-11-30" → "30/11/2026". */
export function formatDateKey(dateKey: string): string {
    const [year, month, day] = dateKey.split("-");
    return `${day}/${month}/${year}`;
}

/**
 * Những ngày cần gửi báo cáo bây giờ, theo thứ tự. Hàm thuần — tách ra để test.
 *
 * - Hôm qua: nếu chưa gửi (máy ngủ đúng giờ gửi, agent tắt cả tối). Chỉ bù MỘT ngày: sau một tuần
 *   tắt máy không ai cần 7 báo cáo dồn một lúc — `/stats` có đủ 7 ngày.
 * - Hôm nay: khi đã qua giờ gửi (`reportAtMinute`, phút trong ngày giờ VN).
 */
export function reportDueDates(now: Date, lastSentDate: string | null, reportAtMinute: number): string[] {
    const today = businessDateKey(now);
    const todayStart = businessDayStart(now);
    const yesterday = businessDateKey(new Date(todayStart.getTime() - DAY_MS / 2));
    const last = lastSentDate ?? "";

    const due: string[] = [];
    if (last < yesterday) due.push(yesterday);
    if (now.getTime() >= todayStart.getTime() + reportAtMinute * 60_000 && last < today) due.push(today);
    return due;
}

export interface ReportContext {
    /** Ngày đang báo có phải hôm nay và còn đang chạy (số liệu chưa chốt) không. */
    partial: boolean;
    /** Trạng thái HIỆN TẠI của hệ thống — luôn in, kể cả khi báo bù hôm qua. */
    state: Pick<AppStateDoc, "circuit_breaker" | "zalo_circuit_breaker" | "zalo_session"> | null;
    now: Date;
}

/** Soạn nội dung báo cáo của một ngày. Hàm thuần — tách ra để test. */
export function formatDailyReport(dateKey: string, doc: DailyMetricsDoc | null, context: ReportContext): string {
    const received = doc?.listings_received ?? 0;
    const extracted = doc?.extraction_count ?? 0;
    const ignored = doc?.listings_ignored ?? 0;
    const needsReview = doc?.listings_needs_review ?? 0;
    // extraction_count đếm mọi lượt trích xuất xong; trừ đi phần bị loại / chờ duyệt là phần đi tiếp.
    const usable = Math.max(0, extracted - ignored - needsReview);

    const usage = (doc?.llm ?? {}) as Partial<Record<LlmProviderId, LlmProviderDayUsage>>;
    const calls = Object.values(usage).reduce((sum, day) => sum + (day?.calls ?? 0), 0);

    const title = context.partial
        ? `📊 HÔM NAY ${formatDateKey(dateKey)} (tính tới ${formatBusinessTime(context.now)})`
        : `📊 BÁO CÁO NGÀY ${formatDateKey(dateKey)}`;

    const lines = [
        title,
        "",
        `📥 Tin Zalo: nhận ${n(received)} · trích xuất ${n(extracted)}`,
        `   → dùng được ${n(usable)} · cần duyệt ${n(needsReview)} · bỏ qua ${n(ignored)}`,
        `✍️ Đã soạn bài: ${n(doc?.compose_count)} phòng`,
        `📤 Bài đăng: ${n(doc?.posts_success)} đã hiển thị · ${n(doc?.posts_pending_approval)} chờ duyệt · ` +
            `${n(doc?.posts_failed)} lỗi`,
        `🤖 Token LLM: ${n(totalTokens(usage))} (${n(calls)} lượt gọi)`,
        formatUsageSummary(usage),
        `💬 Khách mới nhắn: Zalo ${n(doc?.customer_dm_zalo)} · Facebook ${n(doc?.customer_dm_facebook)}`,
    ];

    // Trạng thái hiện tại: chỉ in khi có chuyện, để báo cáo ngày bình thường gọn.
    const problems: string[] = [];
    if (context.state?.circuit_breaker?.tripped) {
        problems.push(`🛑 Đăng Facebook đang DỪNG: ${context.state.circuit_breaker.reason ?? "không rõ lý do"} → kiểm tra rồi /resume`);
    }
    if (context.state?.zalo_circuit_breaker?.tripped) {
        problems.push(`🛑 Zalo đang DỪNG nhận tin: ${context.state.zalo_circuit_breaker.reason ?? "không rõ lý do"} → npm run login:zalo`);
    } else if (context.state && !context.state.zalo_session?.connected) {
        problems.push("⚠️ Zalo đang mất kết nối");
    }
    if (problems.length > 0) lines.push("", ...problems);

    return lines.join("\n");
}

/**
 * Báo cáo của một ngày bất kỳ — dùng chung cho lịch tự gửi và lệnh `/report`. `partial` mặc định:
 * hôm nay thì "tính tới giờ này"; lịch tự gửi truyền false vì sau giờ gửi không còn khung đăng nào.
 */
export async function buildDailyReport(
    dateKey: string,
    now: Date = new Date(),
    partial: boolean = dateKey === businessDateKey(now),
): Promise<string> {
    const [doc, state] = await Promise.all([
        dailyMetrics().findOne({ _id: dateKey }),
        appState().findOne({ _id: APP_STATE_ID }),
    ]);
    return formatDailyReport(dateKey, doc, { partial, state, now });
}

/** Gửi các báo cáo đến hạn. Không bao giờ ném lỗi — lỗi một lượt không được giết lịch. */
export async function sendDueReports(notify: NotifyFn, now: Date = new Date()): Promise<void> {
    if (running) return;
    running = true;
    try {
        const state = await appState().findOne({ _id: APP_STATE_ID });
        const due = reportDueDates(now, state?.daily_report?.last_sent_date ?? null, env.DAILY_REPORT_AT);

        for (const dateKey of due) {
            await notify(await buildDailyReport(dateKey, now, false));
            await appState().updateOne(
                { _id: APP_STATE_ID },
                { $set: { "daily_report.last_sent_date": dateKey, updated_at: new Date() } },
            );
            log.info({ date: dateKey }, "Đã gửi báo cáo ngày lên Telegram");
        }
    } catch (error) {
        log.error({ err: error }, "Gửi báo cáo ngày thất bại");
    } finally {
        running = false;
    }
}

/**
 * Kiểm tra mỗi 15 phút thay vì một cron đúng giờ gửi: node-cron không chạy bù lượt lỡ khi máy ngủ,
 * còn kiểm tra định kỳ + `last_sent_date` thì gửi được ngay khi máy thức dậy và không bao giờ trùng.
 */
export function startDailyReport(notify: NotifyFn): void {
    task = cron.schedule("*/15 * * * *", () => void sendDueReports(notify), { timezone: env.TZ, noOverlap: true });
    startupTimer = setTimeout(() => void sendDueReports(notify), STARTUP_CATCH_UP_DELAY_MS);
    log.info({ at_minute: env.DAILY_REPORT_AT }, "Đã bật báo cáo ngày");
}

export async function stopDailyReport(): Promise<void> {
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = null;
    await task?.stop();
    task = null;
}
