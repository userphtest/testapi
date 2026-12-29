# Xoá tài khoản tự động — Kho Truyện Tranh (Comic Vault)

Job GitHub Actions chạy hằng ngày ~02:17 giờ VN (`cron: 17 19 * * *`), đọc `deletionRequests/{uid}`
trên Firebase Realtime Database `smanga-b69ce`, sau **3 ngày** xoá Firebase Auth + `users/{uid}`.
Sau khi xoá, lượt chạy sau xoá luôn bản ghi `deletionRequests/{uid}`.

## Thiết lập lần đầu (Firebase Console + GitHub)

1. Tạo service account trong Firebase / Google Cloud có quyền **Firebase Authentication Admin**
   và **Realtime Database Admin**; tải file JSON về (KHÔNG commit).
2. Trong repo `userphtest/testapi` → **Settings → Secrets and variables → Actions**:
   - Secret `FIREBASE_SERVICE_ACCOUNT`: toàn bộ nội dung file JSON service account.
   - (Tuỳ chọn) Variable `FIREBASE_DATABASE_URL`: mặc định
     `https://smanga-b69ce-default-rtdb.asia-southeast1.firebasedatabase.app`.
3. Deploy `database.rules.json` của app lên Firebase Realtime Database (Rules) để có node
   `deletionRequests` / `adminSecrets`.
4. Firebase Console → **Authentication → Settings → Authorized domains**: thêm
   `cdn.jsdelivr.net` (và `userphtest.github.io` nếu dùng GitHub Pages) để trang
   `delete-account.html` đăng nhập Google được.
5. Chạy thử: **Actions → Delete accounts → Run workflow**, để `dry_run = true`, nhập UID/email
   vào `email`. Kiểm tra log, sau đó chạy với `dry_run = false` để xoá ngay một tài khoản.

## Chạy trong app / trên web

- App: `Hồ sơ → Xoá tài khoản` ghi `deletionRequests/{uid}/requestedAt`; trong 3 ngày đăng nhập
  lại và bấm `Huỷ yêu cầu xoá` được. Admin: `Quản trị → Xoá tài khoản ngay` gọi chính workflow
  này với UID, khoá GitHub lấy từ RTDB `adminSecrets/deletionRepoToken` (không đưa vào APK).
- Web: `delete-account.html` (repo `userphtest/testapi`) đăng nhập Google rồi ghi cũng node này.

## Khi thêm node dữ liệu theo user

**Bắt buộc** thêm node đó vào `deleteUserData()` trong `src/lib.mjs` và vào test
`test/lib.test.mjs`. Script chỉ xoá những gì được liệt kê, không tự tìm node mới.

Chạy test local: `npm ci && npm test`.
