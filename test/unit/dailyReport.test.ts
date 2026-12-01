import { describe, expect, it, vi } from "vitest";

/**
 * Báo cáo ngày thay cho mọi thông báo từng sự kiện, nên hai thứ phải đúng: gửi ĐÚNG một lần mỗi
 * ngày (kể cả khi máy ngủ đúng giờ gửi), và luôn nói ra khi việc đăng bài đang dừng — cầu dao
 * Facebook từng ngắt 6 ngày liền (25/11–01/12/2026) mà không ai biết.
 */
vi.mock("../../src/db/collections.js", () => ({ appState: () => ({}), dailyMetrics: () => ({}) }));
vi.mock("../../src/notifier/telegramBot.js", () => ({ sendNotification: async () => undefined }));
vi.mock("../../src/utils/logger.js", () => {
    const noop = () => undefined;
    return { childLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

const { reportDueDates, formatDailyReport, formatDateKey } = await import("../../src/notifier/dailyReport.js");

const AT_2330 = 23 * 60 + 30;
/** Giờ VN → Date (VN cố định +07:00). */
const vn = (iso: string) => new Date(`${iso}+07:00`);

describe("reportDueDates", () => {
    it("trước giờ gửi: chưa có gì (hôm qua đã gửi)", () => {
        expect(reportDueDates(vn("2026-12-01T22:00:00"), "2026-11-30", AT_2330)).toEqual([]);
    });

    it("qua giờ gửi: gửi hôm nay, đúng một lần", () => {
        expect(reportDueDates(vn("2026-12-01T23:31:00"), "2026-11-30", AT_2330)).toEqual(["2026-12-01"]);
        expect(reportDueDates(vn("2026-12-01T23:45:00"), "2026-12-01", AT_2330)).toEqual([]);
    });

    it("máy ngủ lúc 23:30: sáng hôm sau gửi bù hôm qua", () => {
        expect(reportDueDates(vn("2026-12-02T08:00:00"), "2026-11-30", AT_2330)).toEqual(["2026-12-01"]);
    });

    it("tắt máy nhiều ngày: chỉ bù MỘT ngày gần nhất, không dồn cả tuần", () => {
        expect(reportDueDates(vn("2026-12-08T09:00:00"), "2026-11-30", AT_2330)).toEqual(["2026-12-07"]);
    });

    it("tắt cả hôm qua và đã qua giờ gửi hôm nay: bù hôm qua rồi gửi hôm nay, theo thứ tự", () => {
        expect(reportDueDates(vn("2026-12-02T23:40:00"), "2026-11-30", AT_2330)).toEqual(["2026-12-01", "2026-12-02"]);
    });

    it("lần chạy đầu tiên (chưa từng gửi): gửi báo cáo hôm qua", () => {
        expect(reportDueDates(vn("2026-12-01T10:00:00"), null, AT_2330)).toEqual(["2026-11-30"]);
    });
});

describe("formatDailyReport", () => {
    const now = vn("2026-12-01T23:30:00");
    const doc = {
        _id: "2026-11-30",
        listings_received: 40,
        listings_ignored: 8,
        listings_needs_review: 2,
        extraction_count: 38,
        compose_count: 28,
        posts_success: 30,
        posts_pending_approval: 4,
        posts_failed: 1,
        customer_dm_zalo: 2,
        customer_dm_facebook: 1,
        llm: {
            "gemini-free": { calls: 17, input_tokens: 30000, output_tokens: 8000, thinking_tokens: 2000, extract_items: 38, compose_items: 28 },
        },
    } as never;

    it("tổng hợp tin trích xuất, bài đăng, token và khách nhắn", () => {
        const text = formatDailyReport("2026-11-30", doc, { partial: false, state: null, now });

        expect(text).toContain("BÁO CÁO NGÀY 30/11/2026");
        expect(text).toContain("nhận 40 · trích xuất 38");
        expect(text).toContain("dùng được 28 · cần duyệt 2 · bỏ qua 8");
        expect(text).toContain("30 đã hiển thị · 4 chờ duyệt · 1 lỗi");
        expect(text).toContain("Token LLM: 40.000 (17 lượt gọi)");
        expect(text).toContain("Zalo 2 · Facebook 1");
        expect(text).not.toContain("DỪNG");
    });

    it("ngày không có số liệu vẫn ra báo cáo toàn số 0 (agent còn sống nhưng không có việc)", () => {
        const text = formatDailyReport("2026-11-30", null, { partial: false, state: null, now });
        expect(text).toContain("nhận 0 · trích xuất 0");
        expect(text).toContain("Chưa có lượt gọi nào");
    });

    it("cầu dao Facebook đang ngắt thì báo cáo nói thẳng ra kèm cách xử lý", () => {
        const state = {
            circuit_breaker: { tripped: true, tripped_at: null, reason: "Phiên Facebook không dùng được", resume_requires_manual_ack: true },
            zalo_circuit_breaker: { tripped: false, tripped_at: null, reason: null, last_disconnect_at: null, reconnect_attempts: 0 },
            zalo_session: { connected: true, last_connected_at: null, last_message_at: null, last_error: null },
        };
        const text = formatDailyReport("2026-11-30", doc, { partial: false, state, now });
        expect(text).toContain("Đăng Facebook đang DỪNG: Phiên Facebook không dùng được");
        expect(text).toContain("/resume");
    });

    it("/report trong ngày ghi rõ là số liệu tính tới giờ này", () => {
        const text = formatDailyReport("2026-12-01", null, { partial: true, state: null, now });
        expect(text).toContain("HÔM NAY 01/12/2026 (tính tới");
    });

    it("formatDateKey", () => {
        expect(formatDateKey("2026-11-30")).toBe("30/11/2026");
    });
});
