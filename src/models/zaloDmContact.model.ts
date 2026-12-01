/**
 * Một cuộc trò chuyện 1-1 trên Zalo ĐÃ được báo lên Telegram. Có document = đã báo rồi, không báo
 * lại nữa (từ 2026-12-01: mỗi cuộc trò chuyện chỉ báo một lần). `_id` là threadId nên việc "báo lần
 * đầu" là một lệnh insert nguyên tử — hai tin đến cùng lúc không thể cùng được báo.
 */
export interface ZaloDmContactDoc {
    /** threadId của cuộc trò chuyện 1-1 (chính là uid người gửi). */
    _id: string;
    name: string;
    first_message_at: Date;
    notified_at: Date;
}
