package cli

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ChrisXHLeung/ScaleTag/cli/internal/protocol"
)

func fixedInteropText() string {
	return "第一行：ScaleTag Secrex 跨端加解密一致性测试。\n第二行：包含中文、标点（测试）与换行符\nThird line: ASCII + 0123456789\n"
}

func fixedInteropBinary() []byte {
	// Deterministic 512-byte fixture containing leading, consecutive, interior, and trailing 0x00 bytes
	// plus non-UTF-8 byte values (0x80..0xff).
	out := make([]byte, 512)
	for i := range out {
		switch {
		case i == 0 || i == 1 || i == 2 || i == 16 || i == 17 || i == 128 || i == 255 || i == 510 || i == 511:
			out[i] = 0x00
		case i%19 == 0:
			out[i] = 0x00
		default:
			out[i] = byte((i*37 + 13) & 0xff)
		}
	}
	return out
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func countNulBytes(b []byte) int {
	n := 0
	for _, v := range b {
		if v == 0x00 {
			n++
		}
	}
	return n
}

func generateInteropTLS(t *testing.T) ([]byte, tls.Certificate) {
	t.Helper()
	now := time.Now().UTC()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate CA key: %v", err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(101),
		Subject:               pkix.Name{CommonName: "ScaleTag Interop Test CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatalf("create CA cert: %v", err)
	}
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate leaf key: %v", err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(102),
		Subject:      pkix.Name{CommonName: "scaletag.top"},
		DNSNames:     []string{"scaletag.top", "www.scaletag.top"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caTmpl, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatalf("create leaf cert: %v", err)
	}
	return caPEM, tls.Certificate{
		Certificate: [][]byte{leafDER, caDER},
		PrivateKey:  leafKey,
	}
}

func resolveCompiledCLIBinary(t *testing.T) string {
	t.Helper()
	if envBin := strings.TrimSpace(os.Getenv("SECREX_TEST_BIN")); envBin != "" {
		if _, err := os.Stat(envBin); err != nil {
			t.Fatalf("SECREX_TEST_BIN=%q not accessible: %v", envBin, err)
		}
		return envBin
	}
	cliRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve cli root: %v", err)
	}
	outBin := filepath.Join(t.TempDir(), "secrex")
	if runtime.GOOS == "windows" {
		outBin += ".exe"
	}
	cmd := exec.Command("go", "build", "-o", outBin, "./cmd/secrex")
	cmd.Dir = cliRoot
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fallback go build failed: %v\n%s", err, string(out))
	}
	return outBin
}

func TestCrossEndCryptoInterop_CompiledGoCLI_vs_SecrexCryptoJS(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell curl wrapper is executed in Linux CI runner")
	}

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node binary required for public/secrex-crypto.js interop: %v", err)
	}
	realCurl, err := exec.LookPath("curl")
	if err != nil {
		t.Fatalf("curl binary required for compiled CLI interop: %v", err)
	}
	cliBin := resolveCompiledCLIBinary(t)
	interopScript, err := filepath.Abs(filepath.Join("..", "..", "testdata", "secrex_interop.mjs"))
	if err != nil {
		t.Fatalf("resolve secrex_interop.mjs: %v", err)
	}

	// Start isolated local loopback HTTPS server implementing the Secrex API contract.
	caPEM, leafCert := generateInteropTLS(t)
	tmpDir := t.TempDir()
	caPath := filepath.Join(tmpDir, "interop-ca.pem")
	if err := os.WriteFile(caPath, caPEM, 0o600); err != nil {
		t.Fatalf("write caPath: %v", err)
	}

	type storedEnvelope struct {
		ID               string `json:"id"`
		Claim            string `json:"claim"`
		Body             string `json:"body"`
		BodyNonce        string `json:"bodyNonce"`
		Wrapped          string `json:"wrapped"`
		WrapNonce        string `json:"wrapNonce"`
		ExpiresInMinutes int    `json:"expiresInMinutes,omitempty"`
		RevokeVerifier   string `json:"-"`
		Session          string `json:"-"`
		Ended            bool   `json:"-"`
	}
	var mu sync.Mutex
	store := make(map[string]*storedEnvelope)

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen loopback tcp4: %v", err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Origin") != "https://scaletag.top" || r.Header.Get("Content-Type") != "application/json" {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"Invalid request origin."}`))
			return
		}
		rawBody, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")

		mu.Lock()
		defer mu.Unlock()

		if r.URL.Path == "/api/secrex/" {
			if err := assertExactJSONKeys(rawBody, []string{"id", "claim", "body", "bodyNonce", "wrapped", "wrapNonce"}, []string{"expiresInMinutes"}); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"Invalid Secrex request."}`))
				return
			}
			var env storedEnvelope
			if err := json.Unmarshal(rawBody, &env); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			env.RevokeVerifier = r.Header.Get("X-Secrex-Revoke-Verifier")
			store[env.ID] = &env
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateResponse{
				ID:        env.ID,
				Revocable: env.RevokeVerifier != "",
				ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
			})
			return
		}

		rest := strings.TrimPrefix(r.URL.Path, "/api/secrex/")
		parts := strings.Split(rest, "/")
		if len(parts) != 2 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		id, action := parts[0], parts[1]
		env, ok := store[id]
		if !ok || env.Ended {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"Secret unavailable."}`))
			return
		}

		switch action {
		case "claim":
			var req protocol.ClaimRequest
			if err := json.Unmarshal(rawBody, &req); err != nil || req.Claim != env.Claim {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"Secret unavailable."}`))
				return
			}
			if env.Session == "" {
				env.Session = req.Session
			} else if env.Session != req.Session {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(protocol.ClaimResponse{
				Body:        env.Body,
				BodyNonce:   env.BodyNonce,
				Wrapped:     env.Wrapped,
				WrapNonce:   env.WrapNonce,
				ExpiresAt:   time.Now().Add(5 * time.Minute).UnixMilli(),
				RemainingMs: 300000,
			})
		case "end":
			var req protocol.EndRequest
			if err := json.Unmarshal(rawBody, &req); err != nil || req.Session != env.Session {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			env.Ended = true
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	_ = srv.Listener.Close()
	srv.Listener = ln
	srv.TLS = &tls.Config{
		Certificates: []tls.Certificate{leafCert},
		MinVersion:   tls.VersionTLS12,
	}
	srv.StartTLS()
	defer srv.Close()

	// Create PATH-prepended test-only curl wrapper that routes scaletag.top:443 to our local HTTPS server.
	wrapperDir := filepath.Join(tmpDir, "bin")
	if err := os.Mkdir(wrapperDir, 0o700); err != nil {
		t.Fatalf("mkdir wrapperDir: %v", err)
	}
	argvLogPath := filepath.Join(tmpDir, "curl-argv.log")
	wrapperScript := `#!/usr/bin/env sh
set -eu
if [ "$#" -lt 1 ] || [ "$1" != "-q" ]; then
  echo "wrapper assertion failed: argv[1] must be -q" >&2
  exit 97
fi
printf '%s\n' "$*" >> "$SECREX_INTEROP_ARGV_LOG"
shift
exec "$SECREX_INTEROP_REAL_CURL" -q \
  --connect-to "scaletag.top:443:${SECREX_INTEROP_TARGET}" \
  --connect-to "www.scaletag.top:443:${SECREX_INTEROP_TARGET}" \
  --cacert "$SECREX_INTEROP_CACERT" \
  "$@"
`
	curlShimPath := filepath.Join(wrapperDir, "curl")
	if err := os.WriteFile(curlShimPath, []byte(wrapperScript), 0o755); err != nil {
		t.Fatalf("write curl shim: %v", err)
	}

	runCompiledCLI := func(args ...string) (string, string) {
		cmd := exec.Command(cliBin, args...)
		baseEnv := os.Environ()
		filteredEnv := make([]string, 0, len(baseEnv)+5)
		for _, kv := range baseEnv {
			if strings.HasPrefix(kv, "PATH=") {
				continue
			}
			filteredEnv = append(filteredEnv, kv)
		}
		cmd.Env = append(filteredEnv,
			"PATH="+wrapperDir+string(os.PathListSeparator)+os.Getenv("PATH"),
			"SECREX_INTEROP_REAL_CURL="+realCurl,
			"SECREX_INTEROP_TARGET="+srv.Listener.Addr().String(),
			"SECREX_INTEROP_CACERT="+caPath,
			"SECREX_INTEROP_ARGV_LOG="+argvLogPath,
		)
		var outBuf, errBuf bytes.Buffer
		cmd.Stdout = &outBuf
		cmd.Stderr = &errBuf
		if err := cmd.Run(); err != nil {
			t.Fatalf("compiled CLI %v failed: %v\nstdout=%s\nstderr=%s", args, err, outBuf.String(), errBuf.String())
		}
		return outBuf.String(), errBuf.String()
	}

	runNodeInterop := func(mode string, payload any) []byte {
		reqBytes, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal node interop input: %v", err)
		}
		cmd := exec.Command(nodeBin, interopScript, mode)
		cmd.Stdin = bytes.NewReader(reqBytes)
		var outBuf, errBuf bytes.Buffer
		cmd.Stdout = &outBuf
		cmd.Stderr = &errBuf
		if err := cmd.Run(); err != nil {
			t.Fatalf("node secrex_interop.mjs %s failed: %v\nstderr=%s", mode, err, errBuf.String())
		}
		return outBuf.Bytes()
	}

	wantTitle := "跨端一致性标题-Secrex"
	wantText := fixedInteropText()
	wantTextBytes := []byte(wantText)
	wantTextSHA := sha256Hex(wantTextBytes)
	wantBinName := "zero-bytes-fixture.bin"
	wantBinBytes := fixedInteropBinary()
	wantBinSHA := sha256Hex(wantBinBytes)
	wantNulCount := countNulBytes(wantBinBytes)
	if wantNulCount < 10 {
		t.Fatalf("expected >=10 NUL bytes in binary fixture, got %d", wantNulCount)
	}

	t.Logf("[MOCK/FIXTURE SCOPE] Compiled Go CLI (%s) + real curl (%s --connect-to 127.0.0.1) + pure Node (%s) loading public/secrex-crypto.js (no browser, zero production requests)", cliBin, realCurl, nodeBin)

	// ===== Direction 1: Compiled Go CLI (send) -> public/secrex-crypto.js (decryptSecretBundle) =====
	titleIn := filepath.Join(tmpDir, "go-title.txt")
	msgIn := filepath.Join(tmpDir, "go-msg.txt")
	binIn := filepath.Join(tmpDir, wantBinName)
	urlOut := filepath.Join(tmpDir, "go-share.url")
	passOut := filepath.Join(tmpDir, "go-share.pass")
	revokeOut := filepath.Join(tmpDir, "go-revoke.json")
	_ = os.WriteFile(titleIn, []byte(wantTitle), 0o600)
	_ = os.WriteFile(msgIn, wantTextBytes, 0o600)
	_ = os.WriteFile(binIn, wantBinBytes, 0o600)

	runCompiledCLI(
		"send",
		"--host", "scaletag.top",
		"--expires", "1h",
		"--title-file", titleIn,
		"--message-file", msgIn,
		"--attach", binIn,
		"--url-out", urlOut,
		"--password-out", passOut,
		"--revoke-out", revokeOut,
	)

	rawURL, err := os.ReadFile(urlOut)
	if err != nil {
		t.Fatalf("read urlOut: %v", err)
	}
	rawPW, err := os.ReadFile(passOut)
	if err != nil {
		t.Fatalf("read passOut: %v", err)
	}
	link, err := protocol.ParseShareLink(string(rawURL))
	if err != nil {
		t.Fatalf("ParseShareLink(go send): %v", err)
	}
	goPassword := strings.TrimSpace(string(rawPW))

	mu.Lock()
	goEnv, ok := store[link.ID]
	mu.Unlock()
	if !ok {
		t.Fatalf("local HTTPS server did not receive Go CLI envelope for id=%s", link.ID)
	}

	jsDecRaw := runNodeInterop("decrypt", map[string]any{
		"id":        goEnv.ID,
		"password":  goPassword,
		"body":      goEnv.Body,
		"bodyNonce": goEnv.BodyNonce,
		"wrapped":   goEnv.Wrapped,
		"wrapNonce": goEnv.WrapNonce,
	})
	var jsDec struct {
		DerivedClaim   string `json:"derivedClaim"`
		Compressed     bool   `json:"compressed"`
		Title          string `json:"title"`
		TextBase64     string `json:"textBase64"`
		TextByteLength int    `json:"textByteLength"`
		TextSha256     string `json:"textSha256"`
		Files          []struct {
			Name        string `json:"name"`
			Type        string `json:"type"`
			Size        int    `json:"size"`
			BytesBase64 string `json:"bytesBase64"`
			Sha256      string `json:"sha256"`
		} `json:"files"`
	}
	if err := json.Unmarshal(jsDecRaw, &jsDec); err != nil {
		t.Fatalf("unmarshal JS decrypt result: %v", err)
	}
	if jsDec.DerivedClaim != goEnv.Claim {
		t.Fatalf("Go->JS deriveClaim mismatch")
	}
	gotJSTextBytes, err := base64.StdEncoding.DecodeString(jsDec.TextBase64)
	if err != nil {
		t.Fatalf("decode JS textBase64: %v", err)
	}
	if jsDec.Title != wantTitle || !bytes.Equal(gotJSTextBytes, wantTextBytes) || jsDec.TextSha256 != wantTextSHA {
		t.Fatalf("Go->JS text mismatch: len=%d/%d sha=%s/%s", len(gotJSTextBytes), len(wantTextBytes), jsDec.TextSha256, wantTextSHA)
	}
	if len(jsDec.Files) != 1 || jsDec.Files[0].Name != wantBinName {
		t.Fatalf("Go->JS files metadata mismatch: %+v", jsDec.Files)
	}
	gotJSBinBytes, err := base64.StdEncoding.DecodeString(jsDec.Files[0].BytesBase64)
	if err != nil {
		t.Fatalf("decode JS file bytesBase64: %v", err)
	}
	if !bytes.Equal(gotJSBinBytes, wantBinBytes) || jsDec.Files[0].Sha256 != wantBinSHA || countNulBytes(gotJSBinBytes) != wantNulCount {
		t.Fatalf("Go->JS binary mismatch: len=%d/%d sha=%s/%s", len(gotJSBinBytes), len(wantBinBytes), jsDec.Files[0].Sha256, wantBinSHA)
	}
	t.Logf("[INTEROP Go->JS] direction=Go->JS text_bytes=%d text_sha256_expected=%s text_sha256_actual=%s byte_exact=true", len(gotJSTextBytes), wantTextSHA, jsDec.TextSha256)
	t.Logf("[INTEROP Go->JS] direction=Go->JS binary_bytes=%d nul_bytes=%d binary_sha256_expected=%s binary_sha256_actual=%s byte_exact=true", len(gotJSBinBytes), wantNulCount, wantBinSHA, jsDec.Files[0].Sha256)

	// ===== Direction 2: public/secrex-crypto.js (encryptSecretBundle) -> Compiled Go CLI (receive --end) =====
	jsEncRaw := runNodeInterop("encrypt", map[string]any{
		"title": wantTitle,
		"text":  wantText,
		"files": []map[string]any{
			{
				"name":        wantBinName,
				"type":        "application/octet-stream",
				"bytesBase64": base64.StdEncoding.EncodeToString(wantBinBytes),
			},
		},
	})
	var jsEnc struct {
		ID       string `json:"id"`
		Password string `json:"password"`
		Payload  struct {
			ID        string `json:"id"`
			Claim     string `json:"claim"`
			Body      string `json:"body"`
			BodyNonce string `json:"bodyNonce"`
			Wrapped   string `json:"wrapped"`
			WrapNonce string `json:"wrapNonce"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(jsEncRaw, &jsEnc); err != nil {
		t.Fatalf("unmarshal JS encrypt result: %v", err)
	}

	mu.Lock()
	store[jsEnc.ID] = &storedEnvelope{
		ID:        jsEnc.Payload.ID,
		Claim:     jsEnc.Payload.Claim,
		Body:      jsEnc.Payload.Body,
		BodyNonce: jsEnc.Payload.BodyNonce,
		Wrapped:   jsEnc.Payload.Wrapped,
		WrapNonce: jsEnc.Payload.WrapNonce,
	}
	mu.Unlock()

	jsURLFile := filepath.Join(tmpDir, "js-share.url")
	jsPWFile := filepath.Join(tmpDir, "js-share.pass")
	goOutTitle := filepath.Join(tmpDir, "from-js-title.txt")
	goOutText := filepath.Join(tmpDir, "from-js-text.txt")
	goOutAttDir := filepath.Join(tmpDir, "from-js-attachments")
	_ = os.Mkdir(goOutAttDir, 0o700)
	_ = os.WriteFile(jsURLFile, []byte("https://scaletag.top/secrex/"+jsEnc.ID+"\n"), 0o600)
	_ = os.WriteFile(jsPWFile, []byte(jsEnc.Password+"\n"), 0o600)

	runCompiledCLI(
		"receive",
		"--url-file", jsURLFile,
		"--password-file", jsPWFile,
		"--title-out", goOutTitle,
		"--out", goOutText,
		"--attachments-dir", goOutAttDir,
		"--end",
	)

	gotGoTitle, err := os.ReadFile(goOutTitle)
	if err != nil {
		t.Fatalf("read goOutTitle: %v", err)
	}
	gotGoText, err := os.ReadFile(goOutText)
	if err != nil {
		t.Fatalf("read goOutText: %v", err)
	}
	gotGoBin, err := os.ReadFile(filepath.Join(goOutAttDir, wantBinName))
	if err != nil {
		t.Fatalf("read goOutBin: %v", err)
	}

	gotGoTextSHA := sha256Hex(gotGoText)
	gotGoBinSHA := sha256Hex(gotGoBin)
	if string(gotGoTitle) != wantTitle || !bytes.Equal(gotGoText, wantTextBytes) || gotGoTextSHA != wantTextSHA {
		t.Fatalf("JS->Go text mismatch: len=%d/%d sha=%s/%s", len(gotGoText), len(wantTextBytes), gotGoTextSHA, wantTextSHA)
	}
	if !bytes.Equal(gotGoBin, wantBinBytes) || gotGoBinSHA != wantBinSHA || countNulBytes(gotGoBin) != wantNulCount {
		t.Fatalf("JS->Go binary mismatch: len=%d/%d sha=%s/%s", len(gotGoBin), len(wantBinBytes), gotGoBinSHA, wantBinSHA)
	}

	mu.Lock()
	ended := store[jsEnc.ID].Ended
	mu.Unlock()
	if !ended {
		t.Fatalf("expected JS->Go receive --end to destroy session on server")
	}

	// Verify curl argv log from compiled binary contained zero passwords, plaintext, or insecure flags.
	argvLogBytes, err := os.ReadFile(argvLogPath)
	if err != nil {
		t.Fatalf("read curl argv log: %v", err)
	}
	argvLog := string(argvLogBytes)
	for _, secret := range []string{goPassword, jsEnc.Password, wantTitle, "第一行", " -k ", "--insecure", " -L ", "--location"} {
		if strings.Contains(argvLog, secret) {
			t.Fatalf("forbidden secret or flag %q found in compiled CLI curl argv log", secret)
		}
	}

	t.Logf("[INTEROP JS->Go] direction=JS->Go text_bytes=%d text_sha256_expected=%s text_sha256_actual=%s byte_exact=true", len(gotGoText), wantTextSHA, gotGoTextSHA)
	t.Logf("[INTEROP JS->Go] direction=JS->Go binary_bytes=%d nul_bytes=%d binary_sha256_expected=%s binary_sha256_actual=%s byte_exact=true", len(gotGoBin), wantNulCount, wantBinSHA, gotGoBinSHA)
}
