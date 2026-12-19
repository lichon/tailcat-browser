// A local DERP relay for the e2e test: WebSocket DERP at /api/derp
// (for the browser demo), classic DERP at /derp (for the native
// tailcat server), over a self-signed TLS cert, plus a plain-HTTP
// listener for browsers (client-map.json) and DERP maps for both sides.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"tailscale.com/derp/derpserver"
	"tailscale.com/net/stun"
	"tailscale.com/types/key"
)

func main() {
	log.SetOutput(os.Stderr)
	srv := derpserver.New(key.NewNode(), log.Printf)
	wsHandler := derpserver.AddWebSocketSupport(srv, derpserver.Handler(srv))

	var apiHits atomic.Int64
	var derpHits atomic.Int64
	var probeHits atomic.Int64
	mux := http.NewServeMux()
	recordProbe := func(path string) {
		if strings.HasSuffix(path, "/derp/probe") || strings.HasSuffix(path, "/derp/latency-check") {
			probeHits.Add(1)
		}
	}
	mux.Handle("/derp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		derpHits.Add(1)
		recordProbe(r.URL.Path)
		wsHandler.ServeHTTP(w, r)
	}))
	mux.Handle("/api/derp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiHits.Add(1)
		recordProbe(r.URL.Path)
		wsHandler.ServeHTTP(w, r)
	}))

	cert, err := selfSignedCert()
	if err != nil {
		log.Fatal(err)
	}
	tlsLn, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{cert},
		NextProtos:   []string{"http/1.1"},
	})
	if err != nil {
		log.Fatal(err)
	}
	go func() { log.Fatal(http.Serve(tlsLn, mux)) }()
	derpPort := tlsLn.Addr().(*net.TCPAddr).Port

	plainLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	go func() { log.Fatal(http.Serve(plainLn, mux)) }()
	plainDerpPort := plainLn.Addr().(*net.TCPAddr).Port

	// Without a STUN responder, netcheck burns ~3s before declaring a
	// report and the native server's home DERP connection is delayed.
	uln, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		var buf [1500]byte
		for {
			n, src, err := uln.ReadFromUDPAddrPort(buf[:])
			if err != nil {
				return
			}
			txid, err := stun.ParseBindingRequest(buf[:n])
			if err != nil {
				continue
			}
			uln.WriteToUDPAddrPort(stun.Response(txid, src), src)
		}
	}()
	stunPort := uln.LocalAddr().(*net.UDPAddr).Port

	mapMux := http.NewServeMux()
	mapMux.HandleFunc("/server-map.json", func(w http.ResponseWriter, r *http.Request) {
		writeMap(w, derpPort, stunPort, "", false)
	})
	mapMux.HandleFunc("/default-map.json", func(w http.ResponseWriter, r *http.Request) {
		writeMap(w, derpPort, stunPort, "", false)
	})
	mapMux.HandleFunc("/client-map.json", func(w http.ResponseWriter, r *http.Request) {
		writeMap(w, plainDerpPort, stunPort, "/api/derp", true)
	})
	mapMux.HandleFunc("/stats", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]int64{"apiDerp": apiHits.Load(), "derpHits": derpHits.Load(), "probeHits": probeHits.Load()})
	})
	httpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	cors := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Headers", "Tailcat-Mode, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	go func() { log.Fatal(http.Serve(httpLn, cors(mapMux))) }()

	json.NewEncoder(os.Stdout).Encode(map[string]any{
		"derpPort":      derpPort,
		"plainDerpPort": plainDerpPort,
		"httpPort":      httpLn.Addr().(*net.TCPAddr).Port,
	})
	select {}
}

func writeMap(w http.ResponseWriter, derpPort, stunPort int, endpoint string, insecureWS bool) {
	node := map[string]any{
		"Name":             "1a",
		"RegionID":         1,
		"HostName":         "127.0.0.1",
		"IPv4":             "127.0.0.1",
		"IPv6":             "none",
		"DERPPort":         derpPort,
		"STUNPort":         stunPort,
		"InsecureForTests": true,
	}
	if endpoint != "" {
		node["Endpoint"] = endpoint
	}
	if insecureWS {
		node["InsecureWS"] = true
	}
	dm := map[string]any{
		"OmitDefaultRegions": true,
		"Regions": map[string]any{
			"1": map[string]any{
				"RegionID":   1,
				"RegionCode": "local",
				"RegionName": "Local test relay",
				"Nodes":      []any{node},
			},
		},
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(dm)
}

func selfSignedCert() (tls.Certificate, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}),
	)
}
