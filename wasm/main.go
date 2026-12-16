// The browser build of this demo exposes two global functions:
// tailcatPing, which pings a tailcat server through its DERP relay,
// and tailcatDial, which opens a TCP stream through the tunnel.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"syscall/js"
	"time"

	"github.com/tailscale/tailcat"
	"go4.org/mem"
	"tailscale.com/types/key"
)

func main() {
	js.Global().Set("tailcatPing", js.FuncOf(tailcatPing))
	js.Global().Set("tailcatDial", js.FuncOf(tailcatDial))
	if f := js.Global().Get("onTailcatReady"); f.Type() == js.TypeFunction {
		f.Invoke()
	}
	select {}
}

// parseClientAddr validates a "tc..." address and returns a version
// that the current tailcat client accepts. Addresses from tailcat
// v0.2.0 and earlier lack a separate disco key; that version reused
// the raw node public key bytes as the disco public key, so re-add it.
func parseClientAddr(addr string) (tailcat.Addr, tailcat.ConnInfo, error) {
	var zero tailcat.ConnInfo
	if addr == "" {
		return "", zero, errors.New("addr is required")
	}
	if !strings.HasPrefix(addr, "tc") {
		return "", zero, errors.New("addr must be a tailcat address (starting with \"tc\")")
	}
	ci, err := tailcat.ParseAddr(tailcat.Addr(addr))
	if err != nil {
		return "", zero, fmt.Errorf("parsing addr: %w", err)
	}
	clientAddr := tailcat.Addr(addr)
	if ci.ServerDiscoPublic.IsZero() {
		raw := ci.ServerPublic.Raw32()
		ci.ServerDiscoPublic = tailcat.DiscoPublic{
			DiscoPublic: key.DiscoPublicFromRaw32(mem.B(raw[:])),
		}
		clientAddr = ci.Addr()
	}
	return clientAddr, ci, nil
}

// providedDERPMap lets the page pass the already-fetched DERP map JSON to
// the wasm client, so the Go client does not fetch it a second time.
type providedDERPMap struct {
	url  string
	data []byte
}

func (c *providedDERPMap) Get(url string) ([]byte, string, time.Time, bool) {
	if url != c.url || len(c.data) == 0 {
		return nil, "", time.Time{}, false
	}
	return c.data, "", time.Now(), true
}

func (c *providedDERPMap) Put(string, []byte, string) error { return nil }

func optDERPMapCache(opts js.Value, derpMapURL string) tailcat.DERPMapCache {
	if derpMapURL == "" {
		return nil
	}
	v := opts.Get("derpMap")
	if v.Type() != js.TypeObject {
		return nil
	}
	data := js.Global().Get("JSON").Call("stringify", v).String()
	if data == "" || data == "{}" {
		return nil
	}
	return &providedDERPMap{url: derpMapURL, data: []byte(data)}
}

func optLogf(v js.Value) func(string, ...any) {
	if v.Get("verbose").Truthy() {
		return log.Printf
	}
	return func(string, ...any) {}
}

// tailcatPing pings a tailcat server.
//
// It takes one options object argument:
//
//	{
//	  addr: string,       // the server's "tc..." address (required)
//	  derpMapURL: string, // absolute URL of the JSON DERP map (required)
//	  verbose: bool,      // optional; log to the console
//	}
//
// It returns a Promise that resolves to:
//
//	{
//	  latencyMs: number,  // DERP round-trip time
//	  regionID: number,   // DERP map region from the address, if it references one
//	  regionHost: string, // relay hostname from the address, if it embeds its region
//	}
func tailcatPing(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejectedPromise(errors.New("tailcatPing requires an options object"))
	}
	opts := args[0]
	addr := optString(opts, "addr")
	derpMapURL := optString(opts, "derpMapURL")
	return makePromise(func() (any, error) {
		if derpMapURL == "" {
			return nil, errors.New("derpMapURL is required")
		}
		clientAddr, ci, err := parseClientAddr(addr)
		if err != nil {
			return nil, err
		}
		regionID := int(ci.RegionID)
		regionHost := ""
		if len(ci.Region) > 0 {
			// The address embeds its relay details and does not use the DERP map.
			regionID = 0
			if nodes := ci.Region[0].Nodes; len(nodes) > 0 {
				regionHost = nodes[0].HostName
			}
		}

		cl := &tailcat.Client{
			Server:       clientAddr,
			DERPMapURL:   derpMapURL,
			DERPMapCache: optDERPMapCache(opts, derpMapURL),
			Logf:         optLogf(opts),
		}
		defer cl.Close()

		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res, err := cl.Ping(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"latencyMs":  float64(res.Latency.Microseconds()) / 1000,
			"regionID":   regionID,
			"regionHost": regionHost,
		}, nil
	})
}

// tailcatDial opens a TCP stream to the server on the given port
// through the tunnel.
//
// It takes one options object argument:
//
//	{
//	  addr: string,       // the server's "tc..." address (required)
//	  derpMapURL: string, // absolute URL of the JSON DERP map (required)
//	  port: number,       // optional TCP port; defaults to 1 like the CLI
//	  verbose: bool,      // optional; log to the console
//	}
//
// It returns a Promise that resolves to a conn object:
//
//	{
//	  port: number,
//	  read: () => Promise<Uint8Array|null>, // null on EOF; no concurrent calls
//	  write: (Uint8Array) => Promise,
//	  closeWrite: () => Promise,
//	  close: () => {},
//	}
func tailcatDial(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejectedPromise(errors.New("tailcatDial requires an options object"))
	}
	opts := args[0]
	addr := optString(opts, "addr")
	derpMapURL := optString(opts, "derpMapURL")
	port := uint16(1)
	if p := opts.Get("port"); p.Type() == js.TypeNumber {
		n := p.Int()
		if n < 0 || n > 65535 {
			return rejectedPromise(errors.New("port must be between 0 and 65535"))
		}
		port = uint16(n)
	}
	return makePromise(func() (any, error) {
		if derpMapURL == "" {
			return nil, errors.New("derpMapURL is required")
		}
		clientAddr, _, err := parseClientAddr(addr)
		if err != nil {
			return nil, err
		}
		q := getSharedDialClient(clientAddr, derpMapURL, optDERPMapCache(opts, derpMapURL), optLogf(opts))
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		if !q.ready.Load() {
			if err := pingUntil(ctx, q.cl); err != nil {
				dropDialClient(q)
				return nil, err
			}
			q.ready.Store(true)
		}
		c, err := q.cl.DialTCPPort(ctx, port)
		if err != nil {
			dropDialClient(q)
			return nil, fmt.Errorf("DialTCPPort: %w", err)
		}
		return makeJSConn(c, port), nil
	})
}

// dialClients keeps one tailcat.Client (and its DERP connection) per
// endpoint+DERP map so tunneled HTTP/WebSocket streams reuse it instead
// of reconnecting to DERP for every request.
type dialClient struct {
	cl    *tailcat.Client
	ready atomic.Bool
}

var (
	dialClientsMu sync.Mutex
	dialClients   = map[string]*dialClient{}
)

func getSharedDialClient(addr tailcat.Addr, derpMapURL string, derpMapCache tailcat.DERPMapCache, logf func(string, ...any)) *dialClient {
	cacheKey := string(addr) + "\x00" + derpMapURL
	dialClientsMu.Lock()
	defer dialClientsMu.Unlock()
	if q := dialClients[cacheKey]; q != nil {
		return q
	}
	q := &dialClient{
		cl: &tailcat.Client{
			Server:       addr,
			Key:          key.NewNode(),
			DERPMapURL:   derpMapURL,
			DERPMapCache: derpMapCache,
			Logf:         logf,
		},
	}
	dialClients[cacheKey] = q
	return q
}

func dropDialClient(q *dialClient) {
	dialClientsMu.Lock()
	for key, v := range dialClients {
		if v == q {
			delete(dialClients, key)
		}
	}
	dialClientsMu.Unlock()
	q.cl.Close()
}

// pingUntil retries the meow/meowed handshake until it succeeds or
// ctx expires. The first pings can be lost while either side's DERP
// connection is still coming up.
func pingUntil(ctx context.Context, cl *tailcat.Client) error {
	for {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := cl.Ping(pctx)
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return fmt.Errorf("ping: %w", err)
		}
	}
}

// makeJSConn wraps a tunneled TCP connection as a JavaScript object.
// read is pull-based: the browser only reads from netstack when the
// page asks for more, so a fast sender stalls on TCP backpressure.
func makeJSConn(c net.Conn, port uint16) js.Value {
	buf := make([]byte, 64<<10)
	return js.ValueOf(map[string]any{
		"port": int(port),
		"read": js.FuncOf(func(this js.Value, args []js.Value) any {
			return makePromise(func() (any, error) {
				n, err := c.Read(buf)
				if n > 0 {
					u8 := js.Global().Get("Uint8Array").New(n)
					js.CopyBytesToJS(u8, buf[:n])
					return u8, nil
				}
				if err == nil || errors.Is(err, io.EOF) {
					return js.Null(), nil
				}
				return nil, err
			})
		}),
		"write": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				return rejectedPromise(errors.New("write requires a Uint8Array"))
			}
			b := make([]byte, args[0].Get("length").Int())
			js.CopyBytesToGo(b, args[0])
			return makePromise(func() (any, error) {
				if _, err := c.Write(b); err != nil {
					return nil, err
				}
				return js.Undefined(), nil
			})
		}),
		"closeWrite": js.FuncOf(func(this js.Value, args []js.Value) any {
			return makePromise(func() (any, error) {
				cw, ok := c.(interface{ CloseWrite() error })
				if !ok {
					return nil, errors.New("connection does not support half-close")
				}
				if err := cw.CloseWrite(); err != nil {
					return nil, err
				}
				return js.Undefined(), nil
			})
		}),
		"close": js.FuncOf(func(this js.Value, args []js.Value) any {
			c.Close()
			return nil
		}),
	})
}

func optString(v js.Value, name string) string {
	if p := v.Get(name); p.Type() == js.TypeString {
		return p.String()
	}
	return ""
}

// makePromise runs f on a new goroutine and returns a JavaScript
// Promise of its result, rejected with a JavaScript Error if f
// returns an error.
func makePromise(f func() (any, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			if res, err := f(); err == nil {
				resolve.Invoke(res)
			} else {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
			}
		}()
		return nil
	})
	defer handler.Release()
	return js.Global().Get("Promise").New(handler)
}

func rejectedPromise(err error) js.Value {
	return js.Global().Get("Promise").Call("reject", js.Global().Get("Error").New(err.Error()))
}
