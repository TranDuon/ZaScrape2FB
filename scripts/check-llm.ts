/**
 * Kiểm tra TỪNG nhà cung cấp LLM đã cấu hình (Gemini miễn phí, Groq, Cloudflare, Gemini trả phí)
 * bằng đúng prompt + schema thật, trên tin thật gần đây trong MongoDB. Chỉ đọc DB, không ghi gì.
 *
 * Chạy sau mỗi lần thêm/đổi key: lỗi schema strict hay key sai chỉ lộ ra đúng ngày Gemini miễn phí
 * hết hạn ngạch và agent rơi sang bên đó — muộn hơn nhiều so với chạy lệnh này ngay.
 *
 * In ra cả bài soạn của từng bên để người đọc so giọng văn: bài nào cũng qua zod, nhưng chỉ người
 * đọc mới biết bài có còn giống "người thật nhượng phòng" không. Kiểm tra tự động bên dưới chỉ bắt
 * được các lỗi rõ ràng (cụm từ cấm, dòng viết hoa, có giá tiền, quá nhiều hashtag).
 *
 * Chạy: npm run check:llm            (mọi bên đã cấu hình)
 *       npm run check:llm -- groq    (chỉ một bên)
 * Mỗi bên tốn 2 lượt gọi (1 trích xuất + 1 soạn bài). Thoát mã 1 nếu có bên nào hỏng.
 */
import { closeMongo, connectMongo } from "../src/db/mongoClient.js";
import { listings } from "../src/db/collections.js";
import { extractListings } from "../src/llm/extractor.js";
import { composePosts } from "../src/llm/composer.js";
import { configuredProviders, restrictToProviderForProbe, type LlmProviderId } from "../src/llm/geminiClient.js";

const EXTRACT_SAMPLE = 3;
const COMPOSE_SAMPLE = 2;

/** Cùng danh sách với COMPOSER_SYSTEM_INSTRUCTION — các cụm bộ lọc spam của nhóm hay bắt. */
const BANNED_PHRASES = ["giá rẻ", "hotline", "cam kết", "inbox ngay", "liên hệ zalo", "siêu phẩm", "chính chủ 100%", "cọc"];

function captionProblems(text: string, hashtags: string[]): string[] {
    const problems: string[] = [];
    const lower = text.toLowerCase();
    for (const phrase of BANNED_PHRASES) if (lower.includes(phrase)) problems.push(`có cụm cấm "${phrase}"`);
    for (const line of text.split("\n")) {
        const letters = line.replace(/[^\p{L}]/gu, "");
        if (letters.length >= 4 && letters === letters.toUpperCase()) problems.push(`dòng viết hoa: "${line.trim()}"`);
    }
    // Số phải đứng riêng (không dính chữ phía trước), nếu không "1n1k" (1 ngủ 1 khách) bị đọc thành "1k".
    if (/(?<![\p{L}\d])\d+([.,]\d+)?\s*(tr\b|triệu|k\b|nghìn|đ\b|vnđ)/iu.test(text)) problems.push("có vẻ có giá tiền");
    if (hashtags.length > 2) problems.push(`${hashtags.length} hashtag (tối đa 2)`);
    return problems;
}

async function checkProvider(id: LlmProviderId): Promise<boolean> {
    console.log(`\n==================== ${id} ====================`);
    restrictToProviderForProbe(id);
    let ok = true;

    const raw = await listings()
        .find({ "raw_message.text": { $exists: true, $ne: "" } })
        .sort({ created_at: -1 })
        .limit(EXTRACT_SAMPLE)
        .toArray();
    try {
        const outcomes = await extractListings(raw);
        const good = outcomes.filter((o) => o.ok);
        const first = good[0];
        console.log(
            `Trích xuất: ${good.length}/${raw.length} tin hợp lệ (zod)` +
                (first?.ok ? ` | ${first.outcome.model} | token ${JSON.stringify(first.outcome.usage)}` : ""),
        );
        for (const [i, outcome] of outcomes.entries()) {
            if (!outcome.ok) {
                ok = false;
                console.log(`  ✗ tin #${i + 1}: ${outcome.error.message}`);
                continue;
            }
            const r = outcome.outcome.result;
            console.log(
                `  ✓ tin #${i + 1}: is_listing=${r.is_listing} conf=${r.confidence} | ${r.address.district ?? "?"} | ` +
                    `${r.price_vnd ?? "?"}đ | ${r.title ?? ""}`,
            );
        }
    } catch (error) {
        ok = false;
        console.log(`✗ Trích xuất hỏng: ${(error as Error).message.slice(0, 400)}`);
    }

    const parsed = await listings()
        .find({ parsed_data: { $ne: null }, status: { $in: ["queued", "posted", "ready"] } })
        .sort({ created_at: -1 })
        .limit(COMPOSE_SAMPLE)
        .toArray();
    try {
        const outcomes = await composePosts(parsed, parsed.map(() => 1));
        for (const [i, outcome] of outcomes.entries()) {
            if (!outcome.ok) {
                ok = false;
                console.log(`✗ Soạn bài phòng #${i + 1}: ${outcome.error.message}`);
                continue;
            }
            if (i === 0) console.log(`Soạn bài: ${outcome.outcome.model} | token ${JSON.stringify(outcome.outcome.usage)}`);
            for (const variation of outcome.outcome.variations) {
                const problems = captionProblems(variation.text, variation.hashtags);
                const words = variation.text.split(/\s+/).filter(Boolean).length;
                console.log(`\n--- Phòng #${i + 1} (${words} từ) ${problems.length ? "⚠ " + problems.join("; ") : "✓"}`);
                console.log(variation.text + (variation.hashtags.length ? `\n${variation.hashtags.join(" ")}` : ""));
            }
        }
    } catch (error) {
        ok = false;
        console.log(`✗ Soạn bài hỏng: ${(error as Error).message.slice(0, 400)}`);
    }

    console.log(`\n${ok ? "PASS" : "FAIL"} ${id}`);
    return ok;
}

async function main(): Promise<void> {
    const only = process.argv[2] as LlmProviderId | undefined;
    const all = configuredProviders();
    const targets = only ? all.filter((id) => id === only) : all;
    if (targets.length === 0) {
        console.log(only ? `Bên "${only}" chưa được cấu hình. Đã cấu hình: ${all.join(", ")}` : "Chưa cấu hình bên nào.");
        process.exit(1);
    }
    console.log(`Thứ tự ưu tiên khi agent chạy: ${all.join(" → ")}`);

    await connectMongo();
    const results: boolean[] = [];
    for (const id of targets) results.push(await checkProvider(id));
    restrictToProviderForProbe(null);
    await closeMongo();

    console.log(`\n${targets.map((id, i) => `${results[i] ? "PASS" : "FAIL"} ${id}`).join("\n")}`);
    process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
