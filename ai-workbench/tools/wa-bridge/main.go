// wa-bridge：用 whatsmeow 把工作台接到 WhatsApp（作为「已关联设备」）。
//
// 为什么不用 Node 的 Baileys：WhatsApp 里的 Muse 是官方机器人（1807055946647697@bot），
// 它的回复用 msmsg 加密、发给它要多套一层 WASA 加密，Baileys 都不支持；whatsmeow 支持。
//
// 和工作台之间：标准输入每行一条命令（JSON），标准输出每行一个事件（JSON）。日志走标准错误。
//
//	命令：{"cmd":"send","req":"1","to":"1807055946647697@bot","text":"你好"}
//	      {"cmd":"send","req":"3","to":"...","text":"说明文字","file":"D:\\a.png","mime":"image/png","name":"a.png"}
//	      {"cmd":"logout","req":"2"}
//	事件：{"type":"qr","code":"..."} / {"type":"connected","me":"...","lid":"..."} / {"type":"disconnected"}
//	      {"type":"logged_out","reason":"..."} / {"type":"message",...} / {"type":"result","req":"1","ok":true,"id":"..."}
//	      {"type":"error","error":"..."}
//
// 参数：-db <数据库文件> -proxy <代理地址，可空> -debug
package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"modernc.org/sqlite"
)

func init() {
	// whatsmeow 认 "sqlite3" 这个名字；modernc 是纯 Go 的 SQLite，不需要 C 编译器
	sql.Register("sqlite3", &sqlite.Driver{})
}

var (
	outMu sync.Mutex
	out   = bufio.NewWriter(os.Stdout)
)

func emit(v map[string]any) {
	outMu.Lock()
	defer outMu.Unlock()
	b, err := json.Marshal(v)
	if err != nil {
		b, _ = json.Marshal(map[string]any{"type": "error", "error": err.Error()})
	}
	out.Write(b)
	out.WriteByte('\n')
	out.Flush()
}

func main() {
	dbPath := flag.String("db", "wa.db", "数据库文件")
	proxy := flag.String("proxy", "", "代理地址，例如 http://127.0.0.1:7897")
	debug := flag.Bool("debug", false, "详细日志（写到标准错误）")
	flag.Parse()

	level := "WARN"
	if *debug {
		level = "DEBUG"
	}
	logger := waLog.Stdout("wa", level, false)
	os.Stdout = os.Stderr // whatsmeow 的日志别混进事件流
	ctx := context.Background()

	container, err := sqlstore.New(ctx, "sqlite3", "file:"+*dbPath+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)", waLog.Stdout("db", "WARN", false))
	if err != nil {
		emit(map[string]any{"type": "fatal", "error": "打不开数据库：" + err.Error()})
		os.Exit(1)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		emit(map[string]any{"type": "fatal", "error": "读不出设备：" + err.Error()})
		os.Exit(1)
	}

	httpClient := http.DefaultClient
	if *proxy != "" {
		if u, err := url.Parse(*proxy); err == nil {
			httpClient = &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(u)}, Timeout: 20 * time.Second}
		}
	}
	// 报 WhatsApp 网页版当前的版本号（太旧的话手机扫码会提示「检查网络」）
	if ver, err := whatsmeow.GetLatestVersion(ctx, httpClient); err == nil && ver != nil {
		store.SetWAVersion(*ver)
	} else if err != nil {
		logger.Warnf("取最新版本号失败，用内置的：%v", err)
	}
	store.DeviceProps.Os = proto.String("AI 工作台")

	client := whatsmeow.NewClient(device, logger)
	if *proxy != "" {
		if err := client.SetProxyAddress(*proxy); err != nil {
			emit(map[string]any{"type": "error", "error": "代理地址不对：" + err.Error()})
		}
	}
	client.AddEventHandler(func(evt any) { handleEvent(client, evt) })

	if client.Store.ID == nil {
		qrChan, err := client.GetQRChannel(ctx)
		if err != nil {
			emit(map[string]any{"type": "fatal", "error": err.Error()})
			os.Exit(1)
		}
		go func() {
			for item := range qrChan {
				switch item.Event {
				case "code":
					emit(map[string]any{"type": "qr", "code": item.Code})
				case "success":
					// 之后会收到 connected
				default:
					emit(map[string]any{"type": "qr_end", "event": item.Event})
				}
			}
		}()
	}
	emit(map[string]any{"type": "status", "linked": client.Store.ID != nil})
	if err := client.Connect(); err != nil {
		emit(map[string]any{"type": "error", "error": "连不上：" + err.Error()})
	}

	// 看门狗：已经关联、但掉线了又没自己连回来（比如代理抖了一下，whatsmeow 重连一次失败就不再试），每 15 秒再连一次
	go func() {
		for range time.Tick(15 * time.Second) {
			if client.Store.ID != nil && !client.IsConnected() {
				if err := client.Connect(); err != nil && !errors.Is(err, whatsmeow.ErrAlreadyConnected) {
					logger.Warnf("重连失败：%v", err)
				}
			}
		}
	}()

	// 读命令
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1024*1024), 16*1024*1024)
	for sc.Scan() {
		var c command
		if err := json.Unmarshal(sc.Bytes(), &c); err != nil {
			continue
		}
		go runCommand(ctx, client, c)
	}
	// 工作台关了标准输入：退出
	client.Disconnect()
}

// 工作台发来的命令。send 带 file 时发图片 / 文件，text 作为说明文字
type command struct {
	Cmd  string `json:"cmd"`
	Req  string `json:"req"`
	To   string `json:"to"`
	Text string `json:"text"`
	File string `json:"file"`
	Mime string `json:"mime"`
	Name string `json:"name"`
}

// 上传文件，做成图片消息或文件消息
func mediaMessage(ctx context.Context, client *whatsmeow.Client, c command) (*waE2E.Message, error) {
	data, err := os.ReadFile(c.File)
	if err != nil {
		return nil, fmt.Errorf("读不了附件：%w", err)
	}
	mime := c.Mime
	if mime == "" {
		mime = http.DetectContentType(data)
	}
	var caption *string
	if c.Text != "" {
		caption = proto.String(c.Text)
	}
	isImage := mime == "image/jpeg" || mime == "image/png" || mime == "image/webp"
	kind := whatsmeow.MediaDocument
	if isImage {
		kind = whatsmeow.MediaImage
	}
	up, err := client.Upload(ctx, data, kind)
	if err != nil {
		return nil, fmt.Errorf("上传附件失败：%w", err)
	}
	if isImage {
		return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
			Caption: caption, Mimetype: proto.String(mime),
			URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey,
			FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: &up.FileLength,
		}}, nil
	}
	name := c.Name
	if name == "" {
		name = "file"
	}
	return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{
		Caption: caption, Mimetype: proto.String(mime), Title: proto.String(name), FileName: proto.String(name),
		URL: &up.URL, DirectPath: &up.DirectPath, MediaKey: up.MediaKey,
		FileEncSHA256: up.FileEncSHA256, FileSHA256: up.FileSHA256, FileLength: &up.FileLength,
	}}, nil
}

func runCommand(ctx context.Context, client *whatsmeow.Client, c command) {
	req := c.Req
	fail := func(err error) { emit(map[string]any{"type": "result", "req": req, "ok": false, "error": err.Error()}) }
	switch c.Cmd {
	case "send":
		jid, err := types.ParseJID(c.To)
		if err != nil {
			fail(fmt.Errorf("对方地址不对：%w", err))
			return
		}
		if !client.IsLoggedIn() {
			fail(fmt.Errorf("WhatsApp 没连上"))
			return
		}
		sctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		msg := &waE2E.Message{Conversation: proto.String(c.Text)}
		if c.File != "" {
			if msg, err = mediaMessage(sctx, client, c); err != nil {
				fail(err)
				return
			}
		}
		resp, err := client.SendMessage(sctx, jid, msg)
		if err != nil {
			fail(err)
			return
		}
		emit(map[string]any{"type": "result", "req": req, "ok": true, "id": resp.ID, "ts": resp.Timestamp.UnixMilli()})
	case "logout":
		lctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		if err := client.Logout(lctx); err != nil {
			fail(err)
			return
		}
		emit(map[string]any{"type": "result", "req": req, "ok": true})
		emit(map[string]any{"type": "logged_out", "reason": "已退出关联"})
		go func() { time.Sleep(300 * time.Millisecond); os.Exit(0) }()
	default:
		fail(fmt.Errorf("不认识的命令：%s", c.Cmd))
	}
}

func handleEvent(client *whatsmeow.Client, evt any) {
	switch e := evt.(type) {
	case *events.Connected:
		me := map[string]any{"type": "connected"}
		if client.Store.ID != nil {
			me["me"] = client.Store.ID.ToNonAD().String()
		}
		if !client.Store.LID.IsEmpty() {
			me["lid"] = client.Store.LID.ToNonAD().String()
		}
		emit(me)
	case *events.PairSuccess:
		emit(map[string]any{"type": "paired", "me": e.ID.ToNonAD().String()})
	case *events.Disconnected:
		emit(map[string]any{"type": "disconnected"})
	case *events.LoggedOut:
		emit(map[string]any{"type": "logged_out", "reason": e.Reason.String()})
	case *events.StreamReplaced:
		emit(map[string]any{"type": "error", "error": "同一个关联在别处登录了（stream replaced）"})
	case *events.UndecryptableMessage:
		emit(map[string]any{"type": "undecryptable", "chat": e.Info.Chat.String(), "sender": e.Info.Sender.String(), "id": e.Info.ID})
	case *events.Message:
		msg := e.Message
		if msg == nil {
			return
		}
		raw, err := protojson.MarshalOptions{UseProtoNames: false, EmitUnpopulated: false}.Marshal(msg)
		if err != nil {
			return
		}
		ev := map[string]any{
			"type":     "message",
			"chat":     e.Info.Chat.ToNonAD().String(),
			"sender":   e.Info.Sender.ToNonAD().String(),
			"id":       e.Info.ID,
			"fromMe":   e.Info.IsFromMe,
			"ts":       e.Info.Timestamp.UnixMilli(),
			"pushName": e.Info.PushName,
			"edit":     string(e.Info.Edit),
			"message":  json.RawMessage(raw),
		}
		if bi := e.Info.MsgBotInfo; bi.EditType != "" {
			ev["botEdit"] = string(bi.EditType)
			ev["botEditTarget"] = string(bi.EditTargetID)
		}
		if mi := e.Info.MsgMetaInfo; mi.TargetID != "" {
			ev["replyTo"] = string(mi.TargetID)
		}
		if strings.HasSuffix(e.Info.Chat.Server, "broadcast") {
			return
		}
		emit(ev)
	}
}
