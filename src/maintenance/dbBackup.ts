import type { Dirent } from "node:fs";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { BSON } from "mongodb";
import { env } from "../config/env.js";
import { getDb } from "../db/mongoClient.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger("maintenance:db-backup");

/**
 * Sao lưu toàn bộ MongoDB ra đĩa: mỗi collection một file `<tên>.jsonl.gz`, mỗi dòng một document
 * dạng EJSON canonical (giữ đúng kiểu ObjectId/Date/Long — JSON thường làm mất).
 *
 * Vì sao tự viết thay vì `mongodump`: Atlas M0 không có backup tự động, còn `mongodump` phải cài
 * thêm bộ MongoDB Database Tools trên mọi máy chạy agent (laptop Windows lẫn VM Linux). Dữ liệu ở
 * đây nhỏ (vài MB, M0 trần 512MB) nên đọc bằng chính driver đang dùng là đủ, và chạy y hệt nhau ở
 * mọi nơi — cùng lý do log rotation và sao lưu phiên chạy trong app chứ không qua cron của OS.
 *
 * Khôi phục (đúng định dạng `mongoimport` đọc được):
 *   gunzip -k listings.jsonl.gz
 *   mongoimport --uri "$MONGODB_URI" --db sale_room_agent --collection listings \
 *       --file listings.jsonl --mode upsert
 */

export interface DbBackupResult {
    destination: string;
    collections: number;
    documents: number;
    bytes: number;
    rotated: number;
}

/** "2026-12-01T09-30-00" — sắp xếp chuỗi = sắp xếp thời gian, dùng được làm tên thư mục trên Windows. */
function stamp(date: Date): string {
    return date.toISOString().slice(0, 19).replace(/:/g, "-");
}

/** Những thư mục cần xoá để chỉ giữ `keep` bản mới nhất. Hàm thuần — tách ra để test. */
export function backupsToDelete(names: string[], keep: number): string[] {
    return [...names].sort().reverse().slice(keep);
}

/** Thời điểm bản sao lưu DB mới nhất, null nếu chưa có — lịch bảo trì dùng để biết đã tới hạn chưa. */
export async function latestDbBackupAt(): Promise<Date | null> {
    let entries: Dirent[];
    try {
        entries = await fs.readdir(path.resolve(env.DB_BACKUP_DIR), { withFileTypes: true });
    } catch {
        return null;
    }

    let latest: Date | null = null;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const stat = await fs.stat(path.join(path.resolve(env.DB_BACKUP_DIR), entry.name));
        if (!latest || stat.mtime > latest) latest = stat.mtime;
    }
    return latest;
}

async function dumpCollection(name: string, file: string): Promise<number> {
    let count = 0;
    const cursor = getDb().collection(name).find({}, { batchSize: 500 });

    async function* lines(): AsyncGenerator<string> {
        for await (const doc of cursor) {
            count += 1;
            yield `${BSON.EJSON.stringify(doc, { relaxed: false })}\n`;
        }
    }

    await pipeline(Readable.from(lines()), createGzip(), createWriteStream(file));
    return count;
}

/**
 * Chụp toàn bộ database vào một thư mục mới trong DB_BACKUP_DIR rồi xoay vòng giữ DB_BACKUP_KEEP bản.
 * Ghi vào thư mục tạm rồi mới đổi tên: một bản sao dở dang (mất mạng giữa chừng) không bao giờ mang
 * tên của một bản sao hợp lệ.
 */
export async function backupDatabase(now: Date = new Date()): Promise<DbBackupResult> {
    const root = path.resolve(env.DB_BACKUP_DIR);
    const finalDir = path.join(root, stamp(now));
    const tempDir = `${finalDir}.partial`;
    await fs.mkdir(tempDir, { recursive: true });

    try {
        const collections = (await getDb().listCollections({}, { nameOnly: true }).toArray())
            .map((info) => info.name)
            .filter((name) => !name.startsWith("system."));

        let documents = 0;
        let bytes = 0;
        for (const name of collections) {
            const file = path.join(tempDir, `${name}.jsonl.gz`);
            documents += await dumpCollection(name, file);
            bytes += (await fs.stat(file)).size;
        }

        await fs.rename(tempDir, finalDir);

        const existing = (await fs.readdir(root, { withFileTypes: true }))
            .filter((entry) => entry.isDirectory() && !entry.name.endsWith(".partial"))
            .map((entry) => entry.name);
        const excess = backupsToDelete(existing, env.DB_BACKUP_KEEP);
        for (const name of excess) await fs.rm(path.join(root, name), { recursive: true, force: true });

        log.info({ destination: finalDir, collections: collections.length, documents, bytes }, "Đã sao lưu MongoDB");
        return { destination: finalDir, collections: collections.length, documents, bytes, rotated: excess.length };
    } catch (error) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
    }
}
