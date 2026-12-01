import cron, { type ScheduledTask } from "node-cron";
import { APP_STATE_ID } from "../config/constants.js";
import { env } from "../config/env.js";
import { appState } from "../db/collections.js";
import type { NotifyFn } from "../jobs/postingWorker.js";
import { cleanupListingImages, cleanupOrphanedScreenshots } from "./imageCleanup.js";
import { closeBrowser, withBrowserLock } from "../facebook/fbBrowser.js";
import { backupDatabase, latestDbBackupAt } from "./dbBackup.js";
import { backupSessions, latestBackupAt } from "./sessionBackup.js";
import { expireStaleListings } from "./listingExpiry.js";
import { sweepStaleAttempts } from "./stalePostReaper.js";
import { getDiskUsage } from "../utils/diskUsage.js";
import { childLogger } from "../utils/logger.js";
import { businessDateKey } from "../utils/time.js";

const log = childLogger("maintenance:cron");

let housekeepingTask: ScheduledTask | null = null;
let diskCheckTask: ScheduledTask | null = null;
let stalePostTask: ScheduledTask | null = null;
let startupCatchUp: NodeJS.Timeout | null = null;

/** Sao lưu phiên khi bản mới nhất đã cũ hơn ngần này. */
const SESSION_BACKUP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Chờ sau khi khởi động rồi mới chạy bù: để Zalo/Telegram/trình duyệt dựng xong trước đã. */
const STARTUP_CATCH_UP_DELAY_MS = 2 * 60 * 1000;
/** Sao lưu lỗi thì chờ ngần này mới thử lại — lịch chạy mỗi giờ, không được báo lỗi mỗi giờ. */
const BACKUP_RETRY_AFTER_FAILURE_MS = 24 * 60 * 60 * 1000;
let lastBackupFailureAt = 0;
/** Sao lưu MongoDB mỗi ngày; 20h thay vì 24h để lịch chạy mỗi giờ không trôi dần sang ngày sau. */
const DB_BACKUP_INTERVAL_MS = 20 * 60 * 60 * 1000;
let lastDbBackupFailureAt = 0;

/** Cho tin quá hạn hết hiệu lực. Lỗi ở đây không được phép giết lịch bảo trì. */
async function runListingExpiry(): Promise<void> {
    try {
        await expireStaleListings();
    } catch (error) {
        log.error({ err: error }, "Cho tin quá hạn hết hiệu lực thất bại");
    }
}

async function runImageCleanup(): Promise<void> {
    try {
        const images = await cleanupListingImages();
        const screenshots = await cleanupOrphanedScreenshots();
        // Chạy mỗi giờ nên chỉ ghi INFO khi thật sự xoá được gì, không thì 24 dòng "xong" vô nghĩa mỗi ngày.
        const removedAnything = images.dirsRemoved > 0 || screenshots > 0;
        log[removedAnything ? "info" : "debug"](
            { listings_cleaned: images.listingsCleaned, dirs_removed: images.dirsRemoved, screenshots_removed: screenshots },
            "Dọn ảnh/screenshot cũ xong",
        );
    } catch (error) {
        log.error({ err: error }, "Dọn ảnh/screenshot thất bại");
    }
}

/**
 * Cảnh báo đầy đĩa chỉ báo một lần mỗi ngày (giờ VN) khi vượt ngưỡng, kể cả khi lần kiểm tra
 * nào trong ngày cũng vượt — nếu không người dùng sẽ nhận tin nhắn giống hệt nhau mỗi giờ.
 * Khi đĩa tụt xuống dưới ngưỡng, cờ tự động được xoá ở lần vượt ngưỡng tiếp theo (không cần
 * dọn cờ chủ động, vì so sánh lại theo ngày hiện tại mỗi lần).
 */
async function runDiskCheck(notify: NotifyFn): Promise<void> {
    try {
        const usage = await getDiskUsage(process.cwd());
        log.debug({ percent_used: usage.percentUsed }, "Kiểm tra dung lượng đĩa");

        if (usage.percentUsed < env.DISK_USAGE_WARN_PERCENT) return;

        const today = businessDateKey();
        const state = await appState().findOne({ _id: APP_STATE_ID });
        if (state?.disk_warning?.last_notified_date === today) return; // đã báo hôm nay rồi

        await appState().updateOne(
            { _id: APP_STATE_ID },
            { $set: { "disk_warning.last_notified_date": today, updated_at: new Date() } },
        );

        const freeGb = (usage.freeBytes / 1024 ** 3).toFixed(1);
        await notify(
            `⚠️ ĐĨA SẮP ĐẦY: đã dùng ${usage.percentUsed}% (còn ${freeGb} GB trống).\n` +
                `Chạy "npx tsx scripts/cleanup-images.ts --force" để giải phóng gấp, hoặc tăng ổ đĩa.`,
        );
        log.warn({ percent_used: usage.percentUsed }, "Đã cảnh báo đầy đĩa qua Telegram");
    } catch (error) {
        log.error({ err: error }, "Kiểm tra dung lượng đĩa thất bại");
    }
}

async function runStalePostSweep(notify: NotifyFn): Promise<void> {
    try {
        await sweepStaleAttempts(notify);
    } catch (error) {
        log.error({ err: error }, "Quét lần đăng treo thất bại");
    }
}

/**
 * Sao lưu phiên nếu bản mới nhất đã quá SESSION_BACKUP_INTERVAL_MS.
 *
 * Đóng trình duyệt trước khi chép, dưới khoá trình duyệt: từ khi có inboxWatcher, trình duyệt mở
 * gần như suốt ngày, và chép hồ sơ Chrome đang mở là chép phải SQLite ghi dở (trên Windows file
 * Cookies còn bị khoá hẳn). Lượt đăng bài/kiểm tra hộp thư kế tiếp tự mở lại trình duyệt.
 */
async function runSessionBackupIfDue(notify: NotifyFn): Promise<void> {
    if (Date.now() - lastBackupFailureAt < BACKUP_RETRY_AFTER_FAILURE_MS) return;

    try {
        const latest = await latestBackupAt();
        if (latest && Date.now() - latest.getTime() < SESSION_BACKUP_INTERVAL_MS) return;

        const result = await withBrowserLock(async () => {
            await closeBrowser();
            return backupSessions();
        });
        log.info({ destination: result.destination }, "Đã sao lưu phiên định kỳ");
    } catch (error) {
        // Sao lưu hỏng là chuyện đáng báo: người dùng đang tin là mình có bản sao dự phòng,
        // và chỉ phát hiện ra là không có đúng vào lúc cần nó nhất.
        lastBackupFailureAt = Date.now();
        const message = error instanceof Error ? error.message : String(error);
        log.error({ err: error }, "Sao lưu phiên định kỳ thất bại");
        await notify(`⚠️ Sao lưu phiên đăng nhập thất bại: ${message}\n\nChạy tay: npm run backup:sessions`);
    }
}

/**
 * Sao lưu MongoDB khi bản mới nhất đã cũ hơn DB_BACKUP_INTERVAL_MS (Atlas M0 không tự backup).
 * Không đụng trình duyệt nên không cần khoá. Lỗi thì báo một lần và chờ 24h, như sao lưu phiên.
 */
async function runDbBackupIfDue(notify: NotifyFn): Promise<void> {
    if (Date.now() - lastDbBackupFailureAt < BACKUP_RETRY_AFTER_FAILURE_MS) return;

    try {
        const latest = await latestDbBackupAt();
        if (latest && Date.now() - latest.getTime() < DB_BACKUP_INTERVAL_MS) return;
        await backupDatabase();
    } catch (error) {
        lastDbBackupFailureAt = Date.now();
        const message = error instanceof Error ? error.message : String(error);
        log.error({ err: error }, "Sao lưu MongoDB thất bại");
        await notify(`⚠️ Sao lưu MongoDB thất bại: ${message}\n\nChạy tay: npm run backup:db`);
    }
}

/**
 * Việc dọn dẹp định kỳ, theo thứ tự cố ý: cho tin quá hạn hết hiệu lực TRƯỚC khi dọn ảnh, để tin vừa
 * chuyển sang `expired` được chính lượt dọn ngay sau thu hồi đĩa luôn.
 */
async function runHousekeeping(notify: NotifyFn): Promise<void> {
    await runListingExpiry();
    await runImageCleanup();
    await runSessionBackupIfDue(notify);
    await runDbBackupIfDue(notify);
}

/**
 * Bật lịch dọn dẹp tự động: cho tin quá hạn hết hiệu lực + dọn ảnh/screenshot + sao lưu phiên khi tới
 * hạn (mỗi giờ, và chạy bù ngay sau khởi động), kiểm tra dung lượng đĩa mỗi giờ, quét lần đăng treo
 * mỗi 10 phút.
 *
 * KHÔNG canh một giờ cố định trong đêm nữa (trước 2026-10-04: 3h00 / 3h15 / 3h45 Chủ nhật). Agent
 * chạy trên laptop, mà laptop thì ngủ lúc 3h sáng: đo trên log, việc cho tin quá hạn hết hiệu lực chỉ
 * chạy được ĐÚNG MỘT đêm trong ba tuần, ảnh 585MB không được dọn, bản sao lưu phiên mới nhất nằm ở
 * 27/8. node-cron không chạy bù nhịp lỡ lúc máy ngủ. Mỗi giờ + bù lúc khởi động thì máy thức lúc nào
 * là việc chạy lúc đó; cả ba việc đều rẻ và an toàn khi chạy giữa ngày (hết hạn chỉ huỷ job
 * `pending`, dọn ảnh chỉ đụng tin đã chung cuộc, sao lưu đi qua khoá trình duyệt).
 * Chọn chạy trong app thay vì crontab riêng của VPS, cùng lý do với log rotation: hành vi giống
 * hệt nhau giữa dev và VPS.
 *
 * Toàn bộ lịch ở đây độc lập với cầu dao Facebook: cầu dao ngắt thì việc đăng bài dừng, nhưng
 * đĩa vẫn đầy lên và bài treo vẫn cần được báo — thậm chí lúc đó còn cần hơn.
 */
export function startMaintenanceScheduler(notify: NotifyFn): void {
    housekeepingTask = cron.schedule("7 * * * *", () => runHousekeeping(notify), {
        timezone: env.TZ,
        noOverlap: true,
    });
    startupCatchUp = setTimeout(() => void runHousekeeping(notify), STARTUP_CATCH_UP_DELAY_MS);
    startupCatchUp.unref();
    diskCheckTask = cron.schedule("0 * * * *", () => void runDiskCheck(notify), { timezone: env.TZ });
    // Dày hơn hẳn hai việc trên: "có thể có bài đã lên Facebook mà hệ thống không biết" là thứ
    // người dùng cần biết trong vòng vài phút, không phải sáng hôm sau.
    stalePostTask = cron.schedule("*/10 * * * *", () => void runStalePostSweep(notify), {
        timezone: env.TZ,
        noOverlap: true,
    });

    log.info({ timezone: env.TZ }, "Đã bật lịch dọn dẹp mỗi giờ (tin quá hạn, ảnh, sao lưu phiên), kiểm tra đĩa và quét lần đăng treo");
}

export async function stopMaintenanceScheduler(): Promise<void> {
    if (startupCatchUp) clearTimeout(startupCatchUp);
    await housekeepingTask?.stop();
    await diskCheckTask?.stop();
    await stalePostTask?.stop();
    startupCatchUp = null;
    housekeepingTask = null;
    diskCheckTask = null;
    stalePostTask = null;
}
