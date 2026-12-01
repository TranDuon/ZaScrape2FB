#!/usr/bin/env bash
# Màn hình ảo để đăng nhập Facebook/Zalo trên máy chủ không có màn hình.
#
#   bash deploy/vnc.sh start   # bật Xvfb (:99) + x11vnc, CHỈ nghe trên localhost:5900
#   bash deploy/vnc.sh stop    # tắt cả hai — chỉ cần bật lúc đăng nhập
#
# Xem màn hình từ máy bạn: mở SSH tunnel rồi trỏ VNC viewer (TightVNC, RealVNC…) vào localhost:5900
#   ssh -L 5900:localhost:5900 azureuser@<IP của VM>
#
# Không đặt mật khẩu VNC vì x11vnc chỉ nghe localhost: muốn vào phải qua SSH trước. TUYỆT ĐỐI không
# mở cổng 5900 trên Network Security Group — đó là màn hình đang đăng nhập Facebook.
set -euo pipefail

DISPLAY_NUM=":99"
RUN_DIR="${XDG_RUNTIME_DIR:-/tmp}/sale-room-vnc"
mkdir -p "$RUN_DIR"

start() {
    if [[ -f "$RUN_DIR/xvfb.pid" ]] && kill -0 "$(cat "$RUN_DIR/xvfb.pid")" 2>/dev/null; then
        echo "Xvfb đã chạy."
    else
        Xvfb "$DISPLAY_NUM" -screen 0 1366x900x24 -nolisten tcp >"$RUN_DIR/xvfb.log" 2>&1 &
        echo $! >"$RUN_DIR/xvfb.pid"
        sleep 1
    fi

    if [[ -f "$RUN_DIR/x11vnc.pid" ]] && kill -0 "$(cat "$RUN_DIR/x11vnc.pid")" 2>/dev/null; then
        echo "x11vnc đã chạy."
    else
        x11vnc -display "$DISPLAY_NUM" -localhost -rfbport 5900 -forever -shared -nopw -quiet \
            >"$RUN_DIR/x11vnc.log" 2>&1 &
        echo $! >"$RUN_DIR/x11vnc.pid"
    fi

    cat <<EOF
Màn hình ảo đã bật ($DISPLAY_NUM), VNC ở localhost:5900 trên VM.
  Máy bạn:  ssh -L 5900:localhost:5900 azureuser@<IP của VM>   rồi VNC viewer -> localhost:5900
  Trên VM:  DISPLAY=$DISPLAY_NUM FB_HEADLESS=false npm run login:facebook
Xong thì: bash deploy/vnc.sh stop
EOF
}

stop() {
    for name in x11vnc xvfb; do
        if [[ -f "$RUN_DIR/$name.pid" ]]; then
            kill "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null || true
            rm -f "$RUN_DIR/$name.pid"
        fi
    done
    echo "Đã tắt màn hình ảo và VNC."
}

case "${1:-}" in
    start) start ;;
    stop) stop ;;
    *) echo "Dùng: bash deploy/vnc.sh start|stop" >&2; exit 1 ;;
esac
