# Web 语音输入推荐部署方式

本文记录 rterminal web 语音输入（SenseVoice push-to-talk）的推荐部署方式。

目标：

- rterminal 本体只监听本机 `127.0.0.1:7878`
- 本机 nginx 监听 `0.0.0.0:8443`，提供 HTTPS
- 浏览器通过 `https://<LAN-IP>:8443/web/` 访问
- 麦克风在 iPhone/iPad Safari 等设备上可用

浏览器只允许在 **Secure Context** 下使用麦克风：

- `https://...`
- `http://localhost`
- `http://127.0.0.1`

所以从局域网 IP 访问时，普通 HTTP 不行，必须走 HTTPS。

---

## 1. 准备模型

语音识别功能默认编译进 release，但运行时如果找不到模型会**静默禁用**，前端只显示 warning，不自动下载。

默认模型目录：

```text
~/.local/share/picc/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/
```

必需文件：

```text
model.int8.onnx
tokens.txt
```

也可以用环境变量覆盖：

```sh
export RTERMINAL_ASR_MODEL_DIR=/path/to/sensevoice-model
```

如果不需要 ASR，可用 `--no-default-features` 构建，避免编译 `sherpa-rs` / ONNX Runtime。

---

## 2. 启动 rterminal

推荐让 rterminal 只监听本机，由 nginx 对外暴露。用环境变量提供 token，避免 token 出现在进程参数里：

```sh
export RTERMINAL_WEB_TOKEN='your-token'
target/release/agent_terminal --api-addr 127.0.0.1:7878
```

浏览器仍会先看到 unlock 页面，输入同一个 token 后取得 HttpOnly cookie。

---

## 3. 生成本地证书

使用 `mkcert` 生成本地 CA 签发的开发证书。相比裸自签 leaf 证书，mkcert 在 macOS/iOS 上更可靠。

```sh
mkdir -p ~/.rterminal/tls ~/.rterminal/proxy/logs

mkcert \
  -cert-file ~/.rterminal/tls/rterminal.pem \
  -key-file  ~/.rterminal/tls/rterminal-key.pem \
  localhost 127.0.0.1 ::1 192.168.0.249 rterminal.local
```

说明：

- `192.168.0.249` 替换成当前 Mac 的 LAN IP
- 如果 LAN IP 变化，需要重新生成证书
- 私钥权限应保持 `600`
- 不要把 `*.pem` / `*-key.pem` 提交进仓库

查看 SAN：

```sh
openssl x509 -in ~/.rterminal/tls/rterminal.pem -noout -ext subjectAltName
```

当前 mkcert CA 路径：

```sh
mkcert -CAROOT
```

通常是：

```text
~/Library/Application Support/mkcert/rootCA.pem
```

---

## 4. nginx 反向代理配置

配置文件：

```text
~/.rterminal/proxy/nginx.conf
```

模板如下。注意 nginx 配置里不要写 `~`，需要把 `/Users/mono` 和 `192.168.0.249` 换成当前机器的实际路径和 LAN IP。

```nginx
worker_processes 1;
error_log /Users/mono/.rterminal/proxy/logs/error.log warn;
pid /Users/mono/.rterminal/proxy/nginx.pid;

events {
    worker_connections 1024;
}

http {
    include /opt/homebrew/etc/nginx/mime.types;
    default_type application/octet-stream;

    access_log /Users/mono/.rterminal/proxy/logs/access.log;
    client_body_temp_path /Users/mono/.rterminal/proxy/client_body_temp;
    proxy_temp_path /Users/mono/.rterminal/proxy/proxy_temp;
    fastcgi_temp_path /Users/mono/.rterminal/proxy/fastcgi_temp;
    uwsgi_temp_path /Users/mono/.rterminal/proxy/uwsgi_temp;
    scgi_temp_path /Users/mono/.rterminal/proxy/scgi_temp;

    client_max_body_size 2m;

    map $http_upgrade $connection_upgrade {
        default upgrade;
        ''      close;
    }

    server {
        listen 8443 ssl;
        listen [::]:8443 ssl;
        server_name localhost rterminal.local 192.168.0.249;

        ssl_certificate     /Users/mono/.rterminal/tls/rterminal.pem;
        ssl_certificate_key /Users/mono/.rterminal/tls/rterminal-key.pem;
        ssl_protocols       TLSv1.2 TLSv1.3;
        ssl_session_cache   shared:SSL:1m;
        ssl_session_timeout 10m;

        location / {
            proxy_pass http://127.0.0.1:7878;
            proxy_http_version 1.1;

            proxy_set_header Host              $http_host;
            proxy_set_header X-Real-IP         $remote_addr;
            proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;

            # WebSocket data plane: /ws/tabs/...
            proxy_set_header Upgrade    $http_upgrade;
            proxy_set_header Connection $connection_upgrade;

            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
        }
    }
}
```

准备目录并检查配置：

```sh
mkdir -p ~/.rterminal/proxy/{logs,client_body_temp,proxy_temp,fastcgi_temp,uwsgi_temp,scgi_temp}
nginx -t -c ~/.rterminal/proxy/nginx.conf
```

启动：

```sh
nginx -c ~/.rterminal/proxy/nginx.conf
```

重载：

```sh
nginx -c ~/.rterminal/proxy/nginx.conf -s reload
```

停止：

```sh
nginx -c ~/.rterminal/proxy/nginx.conf -s stop
```

---

## 5. 客户端信任 CA

### macOS

如果之前运行过：

```sh
mkcert -install
```

本机通常已经信任该 CA。可用下面命令快速检查：

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://127.0.0.1:8443/web/
```

返回 `200` 表示证书链被本机信任。

### iPhone / iPad

把 CA 证书传到设备：

```text
~/Library/Application Support/mkcert/rootCA.pem
```

然后在 iOS 上：

1. 打开 `rootCA.pem`
2. 系统设置 → 通用 → VPN 与设备管理 → 安装描述文件
3. 系统设置 → 通用 → 关于本机 → 证书信任设置
4. 对 mkcert 根证书启用“完全信任”

没有这一步，Safari 可能仍拒绝麦克风。

---

## 6. 访问

本机测试：

```text
https://127.0.0.1:8443/web/
```

局域网 / iPhone / iPad：

```text
https://192.168.0.249:8443/web/
```

或配置本机 DNS / mDNS 后：

```text
https://rterminal.local:8443/web/
```

注意：

- rterminal 的浏览器解锁 token 仍然需要输入
- 麦克风按钮和右 Command push-to-talk 都依赖 HTTPS 或 localhost
- release 构建会 embed web 资源；修改 JS/CSS 后需要重新 `cargo build --release` 并重启 app
- debug 构建会从 `web/` 目录读取资源，刷新浏览器即可

---

## 7. 快捷键

默认：

```text
Right Command
```

前提：

- 快捷输入栏或 xterm 终端有焦点；在终端里按下右 Cmd 时会自动把焦点移到快捷输入栏
- 快捷输入栏里按 Tab 会把焦点交给终端，因此可以全程不触摸屏幕在两者之间往返
- 按住开始录音，松开识别
- 按住期间按其他键会取消语音输入，让原快捷键正常工作

按钮始终可用，适合移动端。

视觉状态：

- 黄色波形：等待麦克风权限
- 绿色波形：正在听，波形幅度跟随实际音量
- 蓝色波形：正在识别

其他 preset 可通过浏览器 localStorage 覆盖：

```js
localStorage.setItem("rterminal.asrHotkey", "control-right");
// 或 alt-right / ctrl-alt-m / ctrl-shift-m
```

---

## 8. 识别结果行为

识别结果会**追加**到底部快捷输入栏，不自动提交。

- 当前内容末尾和识别文本开头都不是空白时，自动补一个空格
- 光标移到末尾
- 用户确认后再按 Return / 点击发送按钮进入 PTY

这样不会绕过 staged input 的输入镜像和所有权检查。

---

## 9. 排障

### mic 按钮 disabled

打开：

```text
https://<host>:8443/web/config
```

应看到：

```json
{"ws_port":7878,"asr":true,"asr_supported":true,"asr_hotkey":"meta-right"}
```

如果 `asr:false`：

- Windows 构建始终是 `false`：该功能在 Windows 上被条件编译排除；`asr_supported` 也为 `false`，客户端隐藏语音控件
- 检查模型目录
- 检查 `model.int8.onnx` / `tokens.txt`
- 检查是否用了 `--no-default-features` 构建

### 麦克风权限被拒

- 确认地址是 HTTPS
- 确认证书 SAN 包含当前访问的 IP/域名
- 确认客户端已信任 mkcert CA
- iPhone/iPad 需要开启“证书信任设置”

### WebSocket 连不上

确认 nginx 配置包含：

```nginx
proxy_http_version 1.1;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $connection_upgrade;
```

### 401

浏览器输入 token 后应写入 HttpOnly cookie。API 客户端可发送：

```text
X-Rterminal-Token: <token>
Authorization: Bearer <token>
```

### LAN IP 本机 curl 超时但 Safari 可访问

本机 shell 可能设置了代理。用：

```sh
curl --noproxy '*' https://192.168.0.249:8443/web/
```

---

## 10. 安全建议

- 不要把 rterminal 的 `7878` 直接暴露到局域网；只暴露 nginx 的 HTTPS 端口
- token 用 `RTERMINAL_WEB_TOKEN` 环境变量提供，不放命令行
- 私钥文件保持 `600`
- 不要把证书和私钥提交到 git
- 只让信任的设备安装 mkcert CA
- 模型首次使用前确认许可条款；当前模型目录只写了 “Ref to FunASR license”
