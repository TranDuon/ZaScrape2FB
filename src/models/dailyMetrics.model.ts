/**
 * Số liệu tổng hợp theo ngày — KHÔNG đặt TTL.
 * Đây là nơi thống kê sống sót sau khi post_jobs/post_history bị TTL 7 ngày dọn đi,
 * nên worker phải cộng dồn ngay khi có sự kiện chứ không tính lại từ lịch sử.
 */
export interface DailyMetricsDoc {
    /** YYYY-MM-DD theo giờ VN. */
    _id: string;
    listings_received: number;
    listings_ignored: number;
    /** Tin rơi vào `needs_review`. Thêm từ 2026-12-01 — document cũ không có, đọc qua `?? 0`. */
    listings_needs_review?: number;
    /**
     * Số người/cuộc trò chuyện MỚI nhắn tới (mỗi cuộc chỉ báo và đếm một lần) — cho báo cáo ngày.
     * Thêm từ 2026-12-01, đọc qua `?? 0`.
     */
    customer_dm_zalo?: number;
    customer_dm_facebook?: number;
    /** Bài đã đăng và ĐANG HIỂN THỊ trên nhóm. */
    posts_success: number;
    /**
     * Bài đã gửi trót lọt nhưng nhóm bật kiểm duyệt nên còn chờ quản trị viên duyệt.
     *
     * Đếm tách khỏi `posts_success` vì hai thứ này khác nhau về kết quả thực tế: bài chờ duyệt
     * chưa ai trên nhóm nhìn thấy và vẫn có thể bị từ chối. Gộp chung sẽ làm thống kê hàng ngày
     * trông đẹp hơn thực tế. Trường thêm sau nên document cũ không có — luôn đọc qua `?? 0`.
     */
    posts_pending_approval?: number;
    posts_failed: number;
    extraction_time_ms_total: number;
    extraction_count: number;
    /**
     * Số tin ĐÃ SOẠN BÀI trong ngày — chính là thứ chặn ngân sách soạn bài (xem composerWorker).
     * Đếm riêng thay vì suy từ post_jobs, vì post_jobs bị TTL 7 ngày dọn đi còn hạn mức thì phải
     * tính đúng ngay trong ngày.
     */
    compose_count: number;
    posting_time_ms_total: number;
    posting_count: number;
    /**
     * Chi tiêu LLM theo từng bên trong ngày (giờ VN), khoá là `LlmProviderId` (`gemini-free`, `groq`,
     * `cloudflare`, `gemini-paid`). Cộng dồn ở `llm/llmUsage.ts` sau mỗi lần gọi thành công — log
     * pino bị xoay vòng còn daily_metrics thì không, nên đây là nơi tra lại được lâu dài. Trường thêm
     * từ 19/10/2026 — document cũ không có, luôn đọc qua `?? {}`.
     */
    llm?: Record<string, LlmProviderDayUsage>;
    updated_at: Date;
}

export interface LlmProviderDayUsage {
    calls: number;
    input_tokens: number;
    /** Phần chữ thật trả về — KHÔNG gồm token suy nghĩ (tính tiền riêng, xem `thinking_tokens`). */
    output_tokens: number;
    thinking_tokens: number;
    /** Số tin đã đưa qua bước trích xuất bằng bên này. */
    extract_items: number;
    /** Số phòng đã soạn bài bằng bên này. */
    compose_items: number;
}
