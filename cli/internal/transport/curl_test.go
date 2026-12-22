package transport

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ChrisXHLeung/ScaleTag/cli/internal/crypto"
)

type curlBridgeRecord struct {
	Argv        []string `json:"argv"`
	HasCurlHome bool     `json:"hasCurlHome"`
}

func TestMain(m *testing.M) {
	if os.Getenv("SECREX_TEST_CURL_BRIDGE") == "1" {
		os.Exit(runCurlBridge())
	}
	os.Exit(m.Run())
}

// runCurlBridge acts as an isolated test-only shim for CurlTransport.Binary.
// It records the exact argv and CURL_HOME environment state produced by CurlTransport.Do,
// then invokes the real system curl binary with --connect-to pointing to the local loopback
// HTTPS server so zero production DNS/network requests are ever made.
func runCurlBridge() int {
	rawArgs := os.Args[1:]
	if len(rawArgs) < 1 || rawArgs[0] != "-q" {
		_, _ = io.WriteString(os.Stderr, "bridge assertion failed: argv[1] must be -q\n")
		return 97
	}

	_, hasCurlHome := os.LookupEnv("CURL_HOME")
	if logPath := os.Getenv("SECREX_TEST_CURL_LOG"); logPath != "" {
		recBytes, err := json.Marshal(curlBridgeRecord{
			Argv:        rawArgs,
			HasCurlHome: hasCurlHome,
		})
		if err == nil {
			f, openErr := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
			if openErr == nil {
				_, _ = f.Write(append(recBytes, '\n'))
				_ = f.Close()
			}
		}
	}

	realCurl := os.Getenv("SECREX_TEST_REAL_CURL")
	targetAddr := os.Getenv("SECREX_TEST_CURL_TARGET")
	caCertPath := os.Getenv("SECREX_TEST_CURL_CACERT")
	if realCurl == "" || targetAddr == "" {
		_, _ = io.WriteString(os.Stderr, "bridge missing SECREX_TEST_REAL_CURL or SECREX_TEST_CURL_TARGET\n")
		return 98
	}

	// Keep -q as argv[1] for real curl, then add --connect-to (and optional --cacert).
	realArgs := []string{
		"-q",
		"--connect-to", "scaletag.top:443:" + targetAddr,
		"--connect-to", "www.scaletag.top:443:" + targetAddr,
	}
	if caCertPath != "" {
		realArgs = append(realArgs, "--cacert", caCertPath)
	}
	realArgs = append(realArgs, rawArgs[1:]...)

	cmd := exec.Command(realCurl, realArgs...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		return 99
	}
	return 0
}

type testPKI struct {
	caCertPEM     []byte
	officialCert  tls.Certificate
	wrongHostCert tls.Certificate
}

func generateTestPKI(t *testing.T) testPKI {
	t.Helper()
	now := time.Now().UTC()

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate CA key failed: %v", err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "ScaleTag Isolated Test CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatalf("create CA cert failed: %v", err)
	}
	caCertPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})

	issueLeaf := func(serial int64, dnsNames []string) tls.Certificate {
		leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatalf("generate leaf key failed: %v", err)
		}
		leafTmpl := &x509.Certificate{
			SerialNumber: big.NewInt(serial),
			Subject:      pkix.Name{CommonName: dnsNames[0]},
			DNSNames:     dnsNames,
			NotBefore:    now.Add(-time.Hour),
			NotAfter:     now.Add(24 * time.Hour),
			KeyUsage:     x509.KeyUsageDigitalSignature,
			ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		}
		leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caTmpl, &leafKey.PublicKey, caKey)
		if err != nil {
			t.Fatalf("create leaf cert failed: %v", err)
		}
		return tls.Certificate{
			Certificate: [][]byte{leafDER, caDER},
			PrivateKey:  leafKey,
		}
	}

	return testPKI{
		caCertPEM:     caCertPEM,
		officialCert:  issueLeaf(2, []string{"scaletag.top", "www.scaletag.top"}),
		wrongHostCert: issueLeaf(3, []string{"wrong.example.test"}),
	}
}

func startLoopbackHTTPS(t *testing.T, cert tls.Certificate, handler http.Handler) *httptest.Server {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp4 loopback failed: %v", err)
	}
	srv := httptest.NewUnstartedServer(handler)
	_ = srv.Listener.Close()
	srv.Listener = ln
	srv.TLS = &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func readBridgeRecords(t *testing.T, logPath string) []curlBridgeRecord {
	t.Helper()
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read bridge log failed: %v", err)
	}
	var out []curlBridgeRecord
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if line == "" {
			continue
		}
		var rec curlBridgeRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("unmarshal bridge log line failed: %v", err)
		}
		out = append(out, rec)
	}
	return out
}

func assertHardenedCurlArgv(t *testing.T, argv []string, wantOrigin, wantURL string, forbiddenSubstrings ...string) {
	t.Helper()
	if len(argv) < 10 || argv[0] != "-q" {
		t.Fatalf("argv[0] must be -q, got %v", argv)
	}
	for _, forbiddenFlag := range []string{"-k", "--insecure", "--proxy-insecure", "-L", "--location", "-d", "--data"} {
		if slices.Contains(argv, forbiddenFlag) {
			t.Fatalf("forbidden curl flag %q present in argv: %v", forbiddenFlag, argv)
		}
	}
	hasPair := func(a, b string) bool {
		for i := 0; i+1 < len(argv); i++ {
			if argv[i] == a && argv[i+1] == b {
				return true
			}
		}
		return false
	}
	requiredPairs := [][2]string{
		{"--proto", "=https"},
		{"--proto-redir", "-all"},
		{"--max-redirs", "0"},
		{"-X", "POST"},
		{"-H", "Origin: " + wantOrigin},
		{"-H", "Content-Type: application/json"},
		{"-H", "Accept: application/json"},
		{"-H", "Cache-Control: no-store"},
		{"--data-binary", "@-"},
		{"--", wantURL},
	}
	for _, p := range requiredPairs {
		if !hasPair(p[0], p[1]) {
			t.Fatalf("missing required curl flag pair (%q, %q) in argv: %v", p[0], p[1], argv)
		}
	}
	if !slices.Contains(argv, "--tlsv1.2") {
		t.Fatalf("missing --tlsv1.2 in argv: %v", argv)
	}
	joined := strings.Join(argv, " ")
	for _, secret := range forbiddenSubstrings {
		if secret != "" && strings.Contains(joined, secret) {
			t.Fatalf("sensitive material leaked into curl argv")
		}
	}
}

func TestBuildCurlArgsSecurityInvariants(t *testing.T) {
	id := crypto.EncodeBase64URL([]byte("0123456789abcdef"))
	verifier := crypto.EncodeBase64URL(bytes.Repeat([]byte{0xab}, 32))

	args, endpoint, err := BuildCurlArgs(Request{
		Origin:         "https://scaletag.top",
		Path:           "/api/secrex/",
		Body:           []byte(`{"sensitive":"body-stays-on-stdin"}`),
		RevokeVerifier: verifier,
	}, 10, 30)
	if err != nil {
		t.Fatalf("BuildCurlArgs create failed: %v", err)
	}
	assertHardenedCurlArgv(t, args, "https://scaletag.top", "https://scaletag.top/api/secrex/", "body-stays-on-stdin")
	if endpoint != "https://scaletag.top/api/secrex/" {
		t.Fatalf("endpoint = %q", endpoint)
	}

	// X-Secrex-Revoke-Verifier must be rejected on non-create endpoints.
	if _, _, err := BuildCurlArgs(Request{
		Origin:         "https://scaletag.top",
		Path:           "/api/secrex/" + id + "/claim",
		RevokeVerifier: verifier,
	}, 10, 30); err == nil {
		t.Fatalf("expected error when RevokeVerifier is set on /claim")
	}

	// Non-official origin or non-443 port must be rejected.
	for _, badOrigin := range []string{"http://scaletag.top", "https://scaletag.top:8443", "https://evil.example.test"} {
		if _, _, err := BuildCurlArgs(Request{Origin: badOrigin, Path: "/api/secrex/"}, 10, 30); err == nil {
			t.Fatalf("expected BuildCurlArgs to reject %q", badOrigin)
		}
	}
	t.Logf("verified BuildCurlArgs invariants: -q first, HTTPS-only, no redirects, no -k, body via stdin only, Origin matched")
}

func TestRealCurlIsolatedLoopbackHTTPS(t *testing.T) {
	realCurl, err := exec.LookPath("curl")
	if err != nil {
		t.Fatalf("system curl binary is required for isolated curl verification: %v", err)
	}

	pki := generateTestPKI(t)
	tmpDir := t.TempDir()
	caPath := filepath.Join(tmpDir, "test-ca.pem")
	if err := os.WriteFile(caPath, pki.caCertPEM, 0o600); err != nil {
		t.Fatalf("write test CA cert failed: %v", err)
	}

	// Malicious .curlrc in CURL_HOME attempting to disable TLS verification and inject headers.
	maliciousCurlHome := filepath.Join(tmpDir, "malicious-curl-home")
	if err := os.Mkdir(maliciousCurlHome, 0o700); err != nil {
		t.Fatalf("mkdir maliciousCurlHome failed: %v", err)
	}
	maliciousRC := "insecure\nlocation\nheader = \"X-Curlrc-Injected: pwned\"\n"
	if err := os.WriteFile(filepath.Join(maliciousCurlHome, ".curlrc"), []byte(maliciousRC), 0o600); err != nil {
		t.Fatalf("write malicious .curlrc failed: %v", err)
	}

	t.Logf("[MOCK/FIXTURE SCOPE] Using real curl (%s) routed via --connect-to scaletag.top:443:127.0.0.1:<ephemeralPort> and ephemeral test CA. Zero production requests.", realCurl)
	t.Logf("[UNVERIFIED SCOPE] Public DNS for scaletag.top, public port 443 reachability, and production WebPKI certificate chain are intentionally excluded in isolated CI.")

	t.Run("TrustedCA_OfficialHosts_Origin_Headers_BodyFields_NoArgvLeak", func(t *testing.T) {
		type capturedReq struct {
			Method         string
			Path           string
			Host           string
			ServerName     string
			Origin         string
			ContentType    string
			Accept         string
			CacheControl   string
			RevokeVerifier string
			CurlrcInjected string
			Body           []byte
		}
		var mu sync.Mutex
		var captured []capturedReq

		srv := startLoopbackHTTPS(t, pki.officialCert, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			bodyBytes, _ := io.ReadAll(r.Body)
			mu.Lock()
			captured = append(captured, capturedReq{
				Method:         r.Method,
				Path:           r.URL.Path,
				Host:           r.Host,
				ServerName:     r.TLS.ServerName,
				Origin:         r.Header.Get("Origin"),
				ContentType:    r.Header.Get("Content-Type"),
				Accept:         r.Header.Get("Accept"),
				CacheControl:   r.Header.Get("Cache-Control"),
				RevokeVerifier: r.Header.Get("X-Secrex-Revoke-Verifier"),
				CurlrcInjected: r.Header.Get("X-Curlrc-Injected"),
				Body:           bodyBytes,
			})
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"ok","revocable":true,"expiresAt":1800000000000}`))
		}))

		logPath := filepath.Join(t.TempDir(), "curl-bridge.jsonl")
		t.Setenv("CURL_HOME", maliciousCurlHome)
		t.Setenv("SECREX_TEST_CURL_BRIDGE", "1")
		t.Setenv("SECREX_TEST_REAL_CURL", realCurl)
		t.Setenv("SECREX_TEST_CURL_TARGET", srv.Listener.Addr().String())
		t.Setenv("SECREX_TEST_CURL_CACERT", caPath)
		t.Setenv("SECREX_TEST_CURL_LOG", logPath)

		tr := &CurlTransport{
			Binary:           os.Args[0],
			ConnectTimeout:   10 * time.Second,
			MaxTime:          20 * time.Second,
			MaxResponseBytes: DefaultMaxResponseBytes,
		}

		sentinelSecret := "SENTINEL_MUST_NOT_APPEAR_IN_ARGV_998877"
		verifier := crypto.EncodeBase64URL(bytes.Repeat([]byte{0x33}, 32))
		reqBody := []byte(`{"id":"` + crypto.EncodeBase64URL([]byte("0123456789abcdef")) + `","claim":"` + sentinelSecret + `"}`)

		for _, tc := range []struct {
			origin string
			host   string
		}{
			{"https://scaletag.top", "scaletag.top"},
			{"https://www.scaletag.top", "www.scaletag.top"},
		} {
			resp, err := tr.Do(context.Background(), Request{
				Origin:         tc.origin,
				Path:           "/api/secrex/",
				Body:           reqBody,
				RevokeVerifier: verifier,
			})
			if err != nil {
				t.Fatalf("real curl Do(%s) failed: %v", tc.origin, err)
			}
			if resp.StatusCode != http.StatusCreated {
				t.Fatalf("real curl Do(%s) status = %d, want 201", tc.origin, resp.StatusCode)
			}
		}

		records := readBridgeRecords(t, logPath)
		if len(records) != 2 || len(captured) != 2 {
			t.Fatalf("expected 2 requests, got records=%d captured=%d", len(records), len(captured))
		}
		for i, tc := range []struct {
			origin string
			host   string
		}{
			{"https://scaletag.top", "scaletag.top"},
			{"https://www.scaletag.top", "www.scaletag.top"},
		} {
			if records[i].HasCurlHome {
				t.Fatalf("CURL_HOME was not stripped from curl child environment")
			}
			assertHardenedCurlArgv(t, records[i].Argv, tc.origin, tc.origin+"/api/secrex/", sentinelSecret)
			got := captured[i]
			if got.Method != http.MethodPost || got.Path != "/api/secrex/" {
				t.Fatalf("unexpected method/path: %s %s", got.Method, got.Path)
			}
			if got.Host != tc.host || got.ServerName != tc.host {
				t.Fatalf("Host=%q SNI=%q, want %q", got.Host, got.ServerName, tc.host)
			}
			if got.Origin != tc.origin {
				t.Fatalf("Origin header = %q, want %q", got.Origin, tc.origin)
			}
			if got.ContentType != "application/json" || got.Accept != "application/json" || got.CacheControl != "no-store" {
				t.Fatalf("unexpected headers: ct=%q accept=%q cc=%q", got.ContentType, got.Accept, got.CacheControl)
			}
			if got.RevokeVerifier != verifier {
				t.Fatalf("X-Secrex-Revoke-Verifier header mismatch")
			}
			if got.CurlrcInjected != "" {
				t.Fatalf("malicious .curlrc header leaked: %q", got.CurlrcInjected)
			}
			if !bytes.Equal(got.Body, reqBody) {
				t.Fatalf("stdin request body mismatch on wire")
			}
		}
		t.Logf("[REAL CURL PASS] Verified official hosts (scaletag.top + www.scaletag.top), TLS SNI, HTTPS 443 URL, Origin header, CURL_HOME stripping, .curlrc immunity, and zero argv secret leak")
	})

	t.Run("UntrustedCert_RejectedWithoutInsecureFlag", func(t *testing.T) {
		srv := startLoopbackHTTPS(t, pki.officialCert, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))

		logPath := filepath.Join(t.TempDir(), "curl-untrusted.jsonl")
		t.Setenv("CURL_HOME", maliciousCurlHome)
		t.Setenv("SECREX_TEST_CURL_BRIDGE", "1")
		t.Setenv("SECREX_TEST_REAL_CURL", realCurl)
		t.Setenv("SECREX_TEST_CURL_TARGET", srv.Listener.Addr().String())
		t.Setenv("SECREX_TEST_CURL_CACERT", "")
		t.Setenv("SECREX_TEST_CURL_LOG", logPath)

		tr := &CurlTransport{
			Binary:           os.Args[0],
			ConnectTimeout:   10 * time.Second,
			MaxTime:          20 * time.Second,
			MaxResponseBytes: DefaultMaxResponseBytes,
		}
		_, err := tr.Do(context.Background(), Request{
			Origin: "https://scaletag.top",
			Path:   "/api/secrex/",
			Body:   []byte(`{}`),
		})
		var trErr *Error
		if !errors.As(err, &trErr) {
			t.Fatalf("expected *transport.Error on untrusted cert, got %v", err)
		}
		if trErr.ExitCode == 0 {
			t.Fatalf("expected non-zero curl exit code on untrusted cert, got 0 (err=%v)", trErr)
		}
		t.Logf("[REAL CURL PASS] Untrusted certificate rejected without -k: curl_exit=%d message=%q", trErr.ExitCode, trErr.Message)
	})

	t.Run("HostnameMismatchCert_RejectedWithTrustedCA", func(t *testing.T) {
		srv := startLoopbackHTTPS(t, pki.wrongHostCert, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))

		t.Setenv("SECREX_TEST_CURL_BRIDGE", "1")
		t.Setenv("SECREX_TEST_REAL_CURL", realCurl)
		t.Setenv("SECREX_TEST_CURL_TARGET", srv.Listener.Addr().String())
		t.Setenv("SECREX_TEST_CURL_CACERT", caPath)
		t.Setenv("SECREX_TEST_CURL_LOG", "")

		tr := &CurlTransport{
			Binary:           os.Args[0],
			ConnectTimeout:   10 * time.Second,
			MaxTime:          20 * time.Second,
			MaxResponseBytes: DefaultMaxResponseBytes,
		}
		_, err := tr.Do(context.Background(), Request{
			Origin: "https://scaletag.top",
			Path:   "/api/secrex/",
			Body:   []byte(`{}`),
		})
		var trErr *Error
		if !errors.As(err, &trErr) || trErr.ExitCode == 0 {
			t.Fatalf("expected TLS hostname mismatch *transport.Error with non-zero curl exit, got %v", err)
		}
		t.Logf("[REAL CURL PASS] Hostname mismatch certificate (wrong.example.test vs scaletag.top) rejected: curl_exit=%d message=%q", trErr.ExitCode, trErr.Message)
	})

	t.Run("Redirect301_302_307_RejectedWithoutFollowing", func(t *testing.T) {
		for _, status := range []int{http.StatusMovedPermanently, http.StatusFound, http.StatusTemporaryRedirect} {
			redirectTargetHits := 0
			srv := startLoopbackHTTPS(t, pki.officialCert, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/secrex/redirect-target" {
					redirectTargetHits++
					w.WriteHeader(http.StatusOK)
					return
				}
				w.Header().Set("Location", "https://scaletag.top/api/secrex/redirect-target")
				w.WriteHeader(status)
			}))

			t.Setenv("SECREX_TEST_CURL_BRIDGE", "1")
			t.Setenv("SECREX_TEST_REAL_CURL", realCurl)
			t.Setenv("SECREX_TEST_CURL_TARGET", srv.Listener.Addr().String())
			t.Setenv("SECREX_TEST_CURL_CACERT", caPath)
			t.Setenv("SECREX_TEST_CURL_LOG", "")

			tr := &CurlTransport{
				Binary:           os.Args[0],
				ConnectTimeout:   10 * time.Second,
				MaxTime:          20 * time.Second,
				MaxResponseBytes: DefaultMaxResponseBytes,
			}
			_, err := tr.Do(context.Background(), Request{
				Origin: "https://scaletag.top",
				Path:   "/api/secrex/",
				Body:   []byte(`{}`),
			})
			var trErr *Error
			if !errors.As(err, &trErr) || !errors.Is(err, ErrRedirectBlocked) {
				t.Fatalf("HTTP %d redirect: expected ErrRedirectBlocked wrapped in *transport.Error, got %v", status, err)
			}
			if redirectTargetHits != 0 {
				t.Fatalf("HTTP %d redirect was followed! redirectTargetHits=%d", status, redirectTargetHits)
			}
			t.Logf("[REAL CURL PASS] HTTP %d redirect rejected without following (redirect_target_hits=%d err=%q)", status, redirectTargetHits, trErr.Message)
		}
	})
}
