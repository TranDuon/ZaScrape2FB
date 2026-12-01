/**
 * Liệt kê các nhóm Facebook mà tài khoản đăng bài ĐÃ tham gia, đánh dấu nhóm nào đã có trong
 * collection `groups` và khu vực suy được từ tên — để chọn nhóm mới thêm bằng `seed:groups add`.
 * Chạy: npm run list:fbgroups
 *
 * Chỉ đọc: không tham gia nhóm, không bấm gì. Chỉ lấy nhóm đã là thành viên vì đăng vào nhóm chưa
 * tham gia sẽ thất bại, còn tự động xin vào hàng loạt nhóm là dấu hiệu spam.
 *
 * Hồ sơ Chrome chỉ mở được bởi MỘT tiến trình: phải dừng agent trước (dashboard → Dừng), chạy xong
 * thì bật lại.
 */
import { closeBrowser, checkSession, humanPause, newPage } from "../src/facebook/fbBrowser.js";
import { districtsOfGroup } from "../src/facebook/areaMatcher.js";
import { closeMongo, connectMongo } from "../src/db/mongoClient.js";
import { groups } from "../src/db/collections.js";

const JOINS_URL = "https://www.facebook.com/groups/joins/?nav_source=tab";
/** Danh sách nạp dần khi cuộn; dừng khi vài lần cuộn liên tiếp không thêm nhóm nào. */
const MAX_SCROLLS = 60;
const IDLE_SCROLLS_TO_STOP = 4;

/** Khoá so khớp: id số hoặc slug sau `/groups/`, chữ thường — url trong DB có cả hai dạng. */
function groupKey(url: string): string | null {
    const match = /facebook\.com\/groups\/([^/?#]+)/i.exec(url);
    return match ? decodeURIComponent(match[1] as string).toLowerCase() : null;
}

async function main(): Promise<void> {
    await connectMongo();
    const known = new Set(
        (await groups().find().project<{ url: string }>({ url: 1 }).toArray())
            .map((group) => groupKey(group.url))
            .filter((key): key is string => key !== null),
    );

    const page = await newPage();
    const session = await checkSession(page);
    if (!session.loggedIn) throw new Error(`Phiên Facebook không dùng được: ${session.reason}`);

    await page.goto(JOINS_URL, { waitUntil: "domcontentloaded" });
    await humanPause(2_000, 4_000);

    const found = new Map<string, { name: string; url: string }>();
    let idle = 0;

    for (let i = 0; i < MAX_SCROLLS && idle < IDLE_SCROLLS_TO_STOP; i++) {
        const links = await page.$$eval('a[href*="/groups/"]', (anchors) =>
            anchors.map((anchor) => ({ href: (anchor as unknown as { href: string }).href, text: anchor.textContent?.trim() ?? "" })),
        );

        const before = found.size;
        for (const { href, text } of links) {
            const key = groupKey(href);
            // Bỏ các link điều hướng (feed, discover, joins…) và link không có tên nhóm.
            if (!key || ["feed", "discover", "joins", "create", "notifications"].includes(key)) continue;
            // Thẻ nhóm dính liền dòng "Lần hoạt động gần nhất: …" vào tên, cắt bỏ.
            const name = text.replace(/(Lần hoạt động gần nhất|Last active).*$/i, "").trim();
            if (name.length < 3 || /^(Xem nhóm|View group)$/i.test(name)) continue;
            if (!found.has(key)) found.set(key, { name, url: `https://www.facebook.com/groups/${key}` });
        }

        idle = found.size === before ? idle + 1 : 0;
        // Cuộn bằng con lăn chuột không nạp thêm khi chạy headless (chuột không nằm trên danh sách):
        // kéo tới cuối trang trực tiếp, đúng thứ kích hoạt nạp trang kế tiếp.
        await page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
        await humanPause(2_000, 3_500);
    }

    const rows = [...found.entries()].map(([key, group]) => ({
        ...group,
        known: known.has(key),
        districts: districtsOfGroup({ name: group.name, areas: null }),
    }));
    rows.sort((a, b) => Number(a.known) - Number(b.known) || b.districts.length - a.districts.length);

    console.log(`\n=== ${rows.length} nhóm đã tham gia (${rows.filter((row) => row.known).length} đã có trong DB) ===\n`);
    for (const row of rows) {
        const mark = row.known ? "[ĐÃ CÓ]" : "[MỚI]  ";
        const area = row.districts.length > 0 ? row.districts.join(", ") : "-";
        console.log(`${mark} ${row.name}\n         ${row.url}\n         khu vực: ${area}`);
    }
}

main()
    .catch((error) => {
        console.error("Lỗi:", error instanceof Error ? error.message : error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await closeBrowser();
        await closeMongo();
    });
