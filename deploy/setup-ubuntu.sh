#!/usr/bin/env bash
# Cài đặt máy chủ cho Sale Room Agent trên Ubuntu 22.04/24.04 x64 (Azure VM, hoặc VPS bất kỳ).
#
#   sudo bash deploy/setup-ubuntu.sh
#
# Chạy lại nhiều lần vẫn an toàn (bước nào đã xong thì bỏ qua). Script KHÔNG bật agent: việc đó làm
# SAU khi đã đăng nhập Facebook + Zalo ngay trên máy này — xem RUNBOOK mục "Triển khai lên Azure".
#
# Biến có thể đổi:
#   APP_USER  user chạy agent        (mặc định: người gọi sudo, thường là azureuser)
#   APP_DIR   thư mục chứa mã nguồn  (mặc định: /opt/sale-room-agent)
#   SWAP_GB   dung lượng swap        (mặc định: 3 — B1s chỉ có 1 GB RAM, Chrome + Node cần ~1-1.3 GB)
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "Cần chạy bằng sudo: sudo bash deploy/setup-ubuntu.sh" >&2
    exit 1
fi

APP_USER="${APP_USER:-${SUDO_USER:-azureuser}}"
APP_DIR="${APP_DIR:-/opt/sale-room-agent}"
SWAP_GB="${SWAP_GB:-3}"
NODE_MAJOR=22
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

step() { echo; echo "==> $*"; }

# Google Chrome bản chính thức (code dùng channel: "chrome") KHÔNG có bản Linux ARM.
if [[ "$(dpkg --print-architecture)" != "amd64" ]]; then
    echo "Máy này là $(dpkg --print-architecture). Cần VM x64 (Intel/AMD), không dùng được dòng ARM (B*p*)." >&2
    exit 1
fi

step "Múi giờ hệ thống: Asia/Ho_Chi_Minh"
# systemd unit vẫn đặt TZ riêng; đặt cả hệ thống để log của journal/cron cũng theo giờ VN.
timedatectl set-timezone Asia/Ho_Chi_Minh

step "Swap ${SWAP_GB} GB"
if swapon --show | grep -q '/swapfile'; then
    echo "Đã có /swapfile, bỏ qua."
else
    fallocate -l "${SWAP_GB}G" /swapfile
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
# Chỉ dùng swap khi thật sự thiếu RAM — swap trên đĩa mạng của cloud chậm.
echo 'vm.swappiness=20' > /etc/sysctl.d/90-sale-room-agent.conf
sysctl -q --system

step "Gói hệ thống (git, Xvfb + x11vnc cho lúc đăng nhập, font tiếng Việt + emoji)"
apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -y -q \
    ca-certificates curl git gnupg unzip \
    xvfb x11vnc \
    fonts-noto-core fonts-noto-color-emoji

step "Node.js ${NODE_MAJOR}"
if command -v node >/dev/null && [[ "$(node -v)" == v${NODE_MAJOR}.* ]]; then
    echo "Đã có $(node -v), bỏ qua."
else
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q nodejs
fi

step "Google Chrome"
if command -v google-chrome >/dev/null; then
    echo "Đã có $(google-chrome --version), bỏ qua."
else
    tmp_deb="$(mktemp --suffix=.deb)"
    curl -fsSL -o "$tmp_deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$tmp_deb"
    rm -f "$tmp_deb"
fi

step "Thư mục ứng dụng: $APP_DIR (chủ sở hữu: $APP_USER)"
if [[ "$REPO_DIR" != "$APP_DIR" ]]; then
    echo "Script đang nằm ở $REPO_DIR, khác APP_DIR=$APP_DIR." >&2
    echo "Clone repo vào $APP_DIR rồi chạy lại script từ đó (xem RUNBOOK)." >&2
    exit 1
fi
chown -R "$APP_USER:$APP_USER" "$APP_DIR"

step "Cài thư viện Node (npm ci)"
sudo -u "$APP_USER" -H bash -c "cd '$APP_DIR' && npm ci --no-audit --no-fund"

if [[ -f "$APP_DIR/.env" ]]; then
    chmod 600 "$APP_DIR/.env"
    chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
else
    echo "CHƯA có $APP_DIR/.env — chép từ máy cũ lên bằng scp (xem RUNBOOK) trước khi chạy agent."
fi

step "systemd unit (cài đặt, CHƯA bật)"
sed -e "s#^User=.*#User=${APP_USER}#" \
    -e "s#/opt/sale-room-agent#${APP_DIR}#g" \
    "$APP_DIR/deploy/sale-room-agent.service" > /etc/systemd/system/sale-room-agent.service
systemctl daemon-reload

cat <<EOF

Xong phần cài đặt.
  Node:   $(node -v)
  Chrome: $(google-chrome --version)
  Swap:   $(swapon --show=SIZE --noheadings | head -1)

Bước tiếp theo (RUNBOOK mục "Triển khai lên Azure"):
  1. Đảm bảo agent trên máy cũ ĐÃ TẮT (hai nơi cùng chạy = hai phiên Zalo đá nhau).
  2. bash deploy/vnc.sh start   # rồi mở SSH tunnel + VNC viewer từ máy bạn
  3. DISPLAY=:99 FB_HEADLESS=false npm run login:facebook
  4. npm run login:zalo          # quét file QR in ra (xem qua VNC hoặc scp về)
  5. bash deploy/vnc.sh stop
  6. sudo systemctl enable --now sale-room-agent
EOF
