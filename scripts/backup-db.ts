/**
 * Sao lưu toàn bộ MongoDB ra DB_BACKUP_DIR (mỗi collection một file .jsonl.gz, EJSON canonical).
 * Chạy: npm run backup:db
 *
 * Agent tự chạy việc này mỗi ngày (src/maintenance/cronJobs.ts) — lệnh tay dùng trước khi làm
 * việc gì rủi ro với dữ liệu (chuyển máy, xoá hàng loạt, sửa schema). Cách khôi phục: xem chú thích
 * đầu src/maintenance/dbBackup.ts hoặc RUNBOOK mục "Sao lưu & khôi phục".
 */
import { env } from "../src/config/env.js";
import { closeMongo, connectMongo } from "../src/db/mongoClient.js";
import { backupDatabase } from "../src/maintenance/dbBackup.js";
import { logger } from "../src/utils/logger.js";

async function main(): Promise<void> {
    await connectMongo();
    try {
        const result = await backupDatabase();
        console.log("\nĐã sao lưu MongoDB.");
        console.log(`  Thư mục: ${result.destination}`);
        console.log(`  ${result.collections} collection, ${result.documents} document, ${(result.bytes / 1024).toFixed(0)} KB (nén)`);
        console.log(`  Đã xoá ${result.rotated} bản cũ (giữ ${env.DB_BACKUP_KEEP} bản gần nhất)`);
        console.log("\nNhớ copy ra khỏi máy chủ định kỳ — mất máy là mất luôn bản sao nằm trên đó.");
    } finally {
        await closeMongo();
    }
}

main().catch((error) => {
    logger.error({ err: error }, "Sao lưu MongoDB thất bại");
    process.exit(1);
});
