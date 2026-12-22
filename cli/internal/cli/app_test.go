package cli

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ChrisXHLeung/ScaleTag/cli/internal/crypto"
	"github.com/ChrisXHLeung/ScaleTag/cli/internal/protocol"
	"github.com/ChrisXHLeung/ScaleTag/cli/internal/transport"
)

// mockSecrexServer faithfully simulates src/secrex.js + src/secrex-store.js + src/app.js
// in memory with deterministic clock control and strict request-field checking.
type mockSecrexServer struct {
	mu      sync.Mutex
	now     time.Time
	records map[string]*mockRecord

	// Optional fault injection hooks for targeted error-path tests.
	nextTransportErr error
	nextStatus       int
	nextStatusBody   string
	tamperClaimResp  func(resp *protocol.ClaimResponse)
	bypassClaimAuth  bool
}

type mockRecord struct {
	id             string
	claim          string
	body           string
	bodyNonce      string
	wrapped        string
	wrapNonce      string
	revokeVerifier string
	pendingUntil   time.Time
	session        string
	sessionUntil   time.Time
	finished       bool
	state          string
}

func newMockSecrexServer() *mockSecrexServer {
	return &mockSecrexServer{
		now:     time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC),
		records: make(map[string]*mockRecord),
	}
}

func (m *mockSecrexServer) Advance(d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.now = m.now.Add(d)
}

func assertExactJSONKeys(raw []byte, required []string, optional []string) error {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return errors.New("invalid JSON object")
	}
	allowed := make(map[string]bool, len(required)+len(optional))
	for _, k := range required {
		if _, ok := obj[k]; !ok {
			return errors.New("missing required field: " + k)
		}
		allowed[k] = true
	}
	for _, k := range optional {
		allowed[k] = true
	}
	for k := range obj {
		if !allowed[k] {
			return errors.New("unexpected extra field: " + k)
		}
	}
	return nil
}

func (m *mockSecrexServer) Do(_ context.Context, req transport.Request) (transport.Response, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if _, _, err := protocol.BuildEndpointURL(req.Origin, req.Path); err != nil {
		return transport.Response{}, &transport.Error{Message: err.Error(), Err: err}
	}
	if m.nextTransportErr != nil {
		err := m.nextTransportErr
		m.nextTransportErr = nil
		return transport.Response{}, err
	}
	if m.nextStatus != 0 {
		code := m.nextStatus
		body := m.nextStatusBody
		m.nextStatus = 0
		m.nextStatusBody = ""
		return transport.Response{StatusCode: code, Body: []byte(body)}, nil
	}

	if req.Path == "/api/secrex/" {
		if err := assertExactJSONKeys(
			req.Body,
			[]string{"id", "claim", "body", "bodyNonce", "wrapped", "wrapNonce"},
			[]string{"expiresInMinutes"},
		); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		var createReq protocol.CreateRequest
		if err := json.Unmarshal(req.Body, &createReq); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		if _, exists := m.records[createReq.ID]; exists {
			return transport.Response{StatusCode: 409, Body: []byte(`{"error":"This share address already exists."}`)}, nil
		}
		lifetimeMin := createReq.ExpiresInMinutes
		if lifetimeMin == 0 {
			lifetimeMin = protocol.DefaultLifetime
		}
		if !protocol.IsValidLifetimeMinutes(lifetimeMin) {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		pendingUntil := m.now.Add(time.Duration(lifetimeMin) * time.Minute)
		m.records[createReq.ID] = &mockRecord{
			id:             createReq.ID,
			claim:          createReq.Claim,
			body:           createReq.Body,
			bodyNonce:      createReq.BodyNonce,
			wrapped:        createReq.Wrapped,
			wrapNonce:      createReq.WrapNonce,
			revokeVerifier: req.RevokeVerifier,
			pendingUntil:   pendingUntil,
			state:          "pending",
		}
		respBytes, _ := json.Marshal(protocol.CreateResponse{
			ID:        createReq.ID,
			Revocable: req.RevokeVerifier != "",
			ExpiresAt: pendingUntil.UnixMilli(),
		})
		return transport.Response{StatusCode: 201, Body: respBytes}, nil
	}

	rest := strings.TrimPrefix(req.Path, "/api/secrex/")
	parts := strings.Split(rest, "/")
	if len(parts) != 2 {
		return transport.Response{StatusCode: 404, Body: []byte(`{"error":"Secret not found."}`)}, nil
	}
	id, action := parts[0], parts[1]
	rec := m.records[id]

	isLive := func(r *mockRecord) bool {
		if r == nil || r.finished {
			return false
		}
		deadline := r.pendingUntil
		if !r.sessionUntil.IsZero() {
			deadline = r.sessionUntil
		}
		if !m.now.Before(deadline) {
			r.finished = true
			r.state = "expired"
			r.revokeVerifier = ""
			return false
		}
		return true
	}

	switch action {
	case "claim":
		if err := assertExactJSONKeys(req.Body, []string{"claim", "session"}, nil); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		var claimReq protocol.ClaimRequest
		if err := json.Unmarshal(req.Body, &claimReq); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		if !isLive(rec) {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret is unavailable or the share password is incorrect."}`)}, nil
		}
		if !m.bypassClaimAuth && rec.claim != claimReq.Claim {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret is unavailable or the share password is incorrect."}`)}, nil
		}
		if rec.session != "" && rec.session != claimReq.Session {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret is unavailable or the share password is incorrect."}`)}, nil
		}
		if rec.session == "" {
			rec.session = claimReq.Session
			sessionDeadline := m.now.Add(5 * time.Minute)
			if rec.pendingUntil.Before(sessionDeadline) {
				sessionDeadline = rec.pendingUntil
			}
			rec.sessionUntil = sessionDeadline
			rec.revokeVerifier = ""
			rec.state = "reading"
		}
		claimResp := protocol.ClaimResponse{
			Body:        rec.body,
			BodyNonce:   rec.bodyNonce,
			Wrapped:     rec.wrapped,
			WrapNonce:   rec.wrapNonce,
			ExpiresAt:   rec.sessionUntil.UnixMilli(),
			RemainingMs: rec.sessionUntil.Sub(m.now).Milliseconds(),
		}
		if m.tamperClaimResp != nil {
			m.tamperClaimResp(&claimResp)
		}
		respBytes, _ := json.Marshal(claimResp)
		return transport.Response{StatusCode: 200, Body: respBytes}, nil

	case "end":
		if err := assertExactJSONKeys(req.Body, []string{"session"}, nil); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		var endReq protocol.EndRequest
		if err := json.Unmarshal(req.Body, &endReq); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		if rec == nil {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret is unavailable or the share password is incorrect."}`)}, nil
		}
		if !isLive(rec) {
			// Matches src/secrex-store.js: already-finished records return 204 idempotently.
			return transport.Response{StatusCode: 204}, nil
		}
		if rec.session != endReq.Session {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret is unavailable or the share password is incorrect."}`)}, nil
		}
		rec.finished = true
		rec.state = "destroyed"
		rec.revokeVerifier = ""
		return transport.Response{StatusCode: 204}, nil

	case "revoke":
		if err := assertExactJSONKeys(req.Body, []string{"revoke"}, nil); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		var revokeReq protocol.RevokeRequest
		if err := json.Unmarshal(req.Body, &revokeReq); err != nil {
			return transport.Response{StatusCode: 400, Body: []byte(`{"error":"Invalid Secrex request."}`)}, nil
		}
		if !isLive(rec) || rec.session != "" || rec.revokeVerifier == "" {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret cannot be revoked or the code is incorrect."}`)}, nil
		}
		if crypto.ComputeRevokeVerifier(id, revokeReq.Revoke) != rec.revokeVerifier {
			return transport.Response{StatusCode: 404, Body: []byte(`{"error":"This secret cannot be revoked or the code is incorrect."}`)}, nil
		}
		rec.finished = true
		rec.state = "revoked"
		rec.revokeVerifier = ""
		return transport.Response{StatusCode: 204}, nil
	}

	return transport.Response{StatusCode: 404, Body: []byte(`{"error":"Endpoint not found."}`)}, nil
}

func runApp(t *testing.T, tr transport.Transport, stdin string, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	app := NewApp(tr)
	app.Stdin = strings.NewReader(stdin)
	app.Stdout = &stdout
	app.Stderr = &stderr
	code := app.Run(context.Background(), args)
	return code, stdout.String(), stderr.String()
}

// craftRawV2Payload builds an authenticated v2 Secrex envelope with an UNSANITIZED attachment filename
// (e.g. "../escape.txt" or "/etc/passwd") to verify client-side path-traversal defense.
func craftRawV2Payload(t *testing.T, title, text, rawFileName string, fileBytes []byte) (id, password, claim string, env protocol.ClaimResponse) {
	t.Helper()
	idBytes := make([]byte, crypto.IDBytes)
	pwBytes := make([]byte, crypto.PasswordBytes)
	dekBytes := make([]byte, crypto.DEKBytes)
	bodyNonce := make([]byte, crypto.NonceBytes)
	wrapNonce := make([]byte, crypto.NonceBytes)
	for _, b := range [][]byte{idBytes, pwBytes, dekBytes, bodyNonce, wrapNonce} {
		if _, err := io.ReadFull(rand.Reader, b); err != nil {
			t.Fatalf("rand.Read failed: %v", err)
		}
	}
	id = crypto.EncodeBase64URL(idBytes)
	password = crypto.EncodeBase64URL(pwBytes)
	var err error
	claim, err = crypto.DeriveClaim(id, password)
	if err != nil {
		t.Fatalf("DeriveClaim failed: %v", err)
	}
	wrapKey, err := crypto.HKDFSHA256(pwBytes, idBytes, []byte("secrex-v1-wrap"), crypto.DEKBytes)
	if err != nil {
		t.Fatalf("HKDFSHA256 wrapKey failed: %v", err)
	}

	headerBytes, err := json.Marshal(map[string]any{
		"v":     2,
		"title": title,
		"text":  text,
		"files": []map[string]any{
			{"name": rawFileName, "type": "application/octet-stream", "size": len(fileBytes)},
		},
	})
	if err != nil {
		t.Fatalf("marshal crafted header failed: %v", err)
	}
	var container bytes.Buffer
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(headerBytes)))
	container.Write(lenBuf[:])
	container.Write(headerBytes)
	container.Write(fileBytes)

	gzBytes, err := crypto.CompressBytes(container.Bytes())
	if err != nil {
		t.Fatalf("CompressBytes failed: %v", err)
	}
	magic := []byte{0x00, 0x53, 0x58, 0x46, crypto.BundleVersionV2, crypto.BundleFlagGzip, 0xff, 0xfe}
	plain := append(magic, gzBytes...)

	sealGCM := func(key, nonce, pt, aad []byte) []byte {
		blk, err := aes.NewCipher(key)
		if err != nil {
			t.Fatalf("aes.NewCipher failed: %v", err)
		}
		gcm, err := cipher.NewGCM(blk)
		if err != nil {
			t.Fatalf("cipher.NewGCM failed: %v", err)
		}
		return gcm.Seal(nil, nonce, pt, aad)
	}

	bodyCT := sealGCM(dekBytes, bodyNonce, plain, crypto.BuildAAD(id, "body"))
	wrappedCT := sealGCM(wrapKey, wrapNonce, dekBytes, crypto.BuildAAD(id, "wrap"))
	env = protocol.ClaimResponse{
		Body:        crypto.EncodeBase64URL(bodyCT),
		BodyNonce:   crypto.EncodeBase64URL(bodyNonce),
		Wrapped:     crypto.EncodeBase64URL(wrappedCT),
		WrapNonce:   crypto.EncodeBase64URL(wrapNonce),
		ExpiresAt:   time.Now().Add(5 * time.Minute).UnixMilli(),
		RemainingMs: 300000,
	}
	return id, password, claim, env
}

func TestContractLifecycle_SendReceiveSameSessionCrossSessionEnd_MockFixture(t *testing.T) {
	t.Logf("[MOCK/FIXTURE SCOPE] In-memory Secrex contract mock matching src/secrex.js + src/secrex-store.js")
	srv := newMockSecrexServer()
	dir := t.TempDir()

	titleFile := filepath.Join(dir, "title.txt")
	msgFile := filepath.Join(dir, "msg.txt")
	attachFile := filepath.Join(dir, "payload.bin")
	urlOut := filepath.Join(dir, "share.url")
	passOut := filepath.Join(dir, "share.pass")
	revokeOut := filepath.Join(dir, "revoke.json")

	wantTitle := "生命周期测试标题"
	wantText := "第一行\n第二行 Secret Content"
	wantAttach := []byte{0x00, 0x11, 0x22, 0x00, 0xff}
	if err := os.WriteFile(titleFile, []byte(wantTitle), 0o600); err != nil {
		t.Fatalf("write titleFile: %v", err)
	}
	if err := os.WriteFile(msgFile, []byte(wantText), 0o600); err != nil {
		t.Fatalf("write msgFile: %v", err)
	}
	if err := os.WriteFile(attachFile, wantAttach, 0o600); err != nil {
		t.Fatalf("write attachFile: %v", err)
	}

	// 1. send
	code, stdout, stderr := runApp(t, srv, "",
		"send",
		"--host", "scaletag.top",
		"--expires", "1h",
		"--title-file", titleFile,
		"--message-file", msgFile,
		"--attach", attachFile,
		"--url-out", urlOut,
		"--password-out", passOut,
		"--revoke-out", revokeOut,
	)
	if code != ExitOK {
		t.Fatalf("send exit=%d want=%d stderr=%q", code, ExitOK, stderr)
	}
	passBytes, err := os.ReadFile(passOut)
	if err != nil {
		t.Fatalf("read passOut: %v", err)
	}
	password := strings.TrimSpace(string(passBytes))
	if strings.Contains(stdout, password) || strings.Contains(stderr, password) {
		t.Fatalf("password leaked to stdout/stderr despite --password-out")
	}
	if runtime.GOOS != "windows" {
		for _, p := range []string{urlOut, passOut, revokeOut} {
			info, err := os.Stat(p)
			if err != nil {
				t.Fatalf("stat output %s failed: %v", p, err)
			}
			if info.Mode().Perm() != 0o600 {
				t.Fatalf("output %s mode = %o, want 0600", p, info.Mode().Perm())
			}
		}
	}

	// 2. receive (first claim) -> saves session
	out1 := filepath.Join(dir, "dec1.txt")
	titleOut1 := filepath.Join(dir, "title1.txt")
	attachDir1 := filepath.Join(dir, "att1")
	sessionOut := filepath.Join(dir, "session.json")
	if err := os.Mkdir(attachDir1, 0o700); err != nil {
		t.Fatalf("mkdir attachDir1: %v", err)
	}
	code, _, stderr = runApp(t, srv, "",
		"receive",
		"--url-file", urlOut,
		"--password-file", passOut,
		"--out", out1,
		"--title-out", titleOut1,
		"--attachments-dir", attachDir1,
		"--session-out", sessionOut,
	)
	if code != ExitOK {
		t.Fatalf("first receive exit=%d want=%d stderr=%q", code, ExitOK, stderr)
	}
	gotText, _ := os.ReadFile(out1)
	gotTitle, _ := os.ReadFile(titleOut1)
	gotAtt, _ := os.ReadFile(filepath.Join(attachDir1, "payload.bin"))
	if string(gotText) != wantText || string(gotTitle) != wantTitle || !bytes.Equal(gotAtt, wantAttach) {
		t.Fatalf("decrypted content mismatch on first claim")
	}

	// 3. Same-session reclaim (allowed by src/secrex-store.js while reading session is active)
	out2 := filepath.Join(dir, "dec2.txt")
	code, _, stderr = runApp(t, srv, "",
		"receive",
		"--url-file", urlOut,
		"--password-file", passOut,
		"--session-file", sessionOut,
		"--out", out2,
	)
	if code != ExitOK {
		t.Fatalf("same-session reclaim exit=%d want=%d stderr=%q", code, ExitOK, stderr)
	}
	gotText2, _ := os.ReadFile(out2)
	if string(gotText2) != wantText {
		t.Fatalf("same-session reclaim text mismatch")
	}

	// 4. Cross-session rejection (new session token must fail with ExitServer = 4)
	otherSessFile := filepath.Join(dir, "other.sess")
	otherSess, _ := crypto.GenerateSessionToken()
	_ = os.WriteFile(otherSessFile, []byte(otherSess+"\n"), 0o600)
	outCross := filepath.Join(dir, "cross.txt")
	code, _, _ = runApp(t, srv, "",
		"receive",
		"--url-file", urlOut,
		"--password-file", passOut,
		"--session-file", otherSessFile,
		"--out", outCross,
	)
	if code != ExitServer {
		t.Fatalf("cross-session receive exit=%d want=%d", code, ExitServer)
	}
	if _, statErr := os.Stat(outCross); !os.IsNotExist(statErr) {
		t.Fatalf("cross-session failure must not create output file")
	}

	// 5. Revoke after claim must fail (ExitServer = 4)
	code, _, _ = runApp(t, srv, "", "revoke", "--revoke-file", revokeOut)
	if code != ExitServer {
		t.Fatalf("revoke after claim exit=%d want=%d", code, ExitServer)
	}

	// 6. End with wrong session must fail (ExitServer = 4)
	code, _, _ = runApp(t, srv, "", "end", "--url-file", urlOut, "--session-file", otherSessFile)
	if code != ExitServer {
		t.Fatalf("end with wrong session exit=%d want=%d", code, ExitServer)
	}

	// 7. End with winning session succeeds (ExitOK = 0)
	code, _, stderr = runApp(t, srv, "", "end", "--session-file", sessionOut)
	if code != ExitOK {
		t.Fatalf("end with winning session exit=%d want=%d stderr=%q", code, ExitOK, stderr)
	}

	// 8. Repeat end after destroyed returns 204 idempotently per src/secrex-store.js (ExitOK = 0)
	code, _, stderr = runApp(t, srv, "", "end", "--session-file", sessionOut)
	if code != ExitOK {
		t.Fatalf("repeat end exit=%d want=%d stderr=%q", code, ExitOK, stderr)
	}

	// 9. Claim after end must fail (ExitServer = 4)
	outAfterEnd := filepath.Join(dir, "after-end.txt")
	code, _, _ = runApp(t, srv, "",
		"receive",
		"--url-file", urlOut,
		"--password-file", passOut,
		"--session-file", sessionOut,
		"--out", outAfterEnd,
	)
	if code != ExitServer {
		t.Fatalf("claim after end exit=%d want=%d", code, ExitServer)
	}
	t.Logf("verified lifecycle contract: send(0) -> receive(0) -> same-session reclaim(0) -> cross-session reject(4) -> revoke-after-claim reject(4) -> wrong-session end reject(4) -> end(0) -> repeat-end idempotent(0) -> claim-after-end reject(4)")
}

func TestContractLifecycle_RevokeAndRepeatRevoke_MockFixture(t *testing.T) {
	t.Logf("[MOCK/FIXTURE SCOPE] In-memory Secrex contract mock matching src/secrex.js + src/secrex-store.js")
	srv := newMockSecrexServer()
	dir := t.TempDir()

	urlOut := filepath.Join(dir, "url.txt")
	passOut := filepath.Join(dir, "pass.txt")
	revokeOut := filepath.Join(dir, "revoke.json")

	code, _, stderr := runApp(t, srv, "unopened secret body",
		"send",
		"--host", "www.scaletag.top",
		"--message-file", "-",
		"--url-out", urlOut,
		"--password-out", passOut,
		"--revoke-out", revokeOut,
	)
	if code != ExitOK {
		t.Fatalf("send exit=%d stderr=%q", code, stderr)
	}

	var rec protocol.RevokeRecord
	rawRevoke, _ := os.ReadFile(revokeOut)
	if err := json.Unmarshal(rawRevoke, &rec); err != nil {
		t.Fatalf("parse revokeOut: %v", err)
	}

	// Wrong revoke secret fails (ExitServer = 4) and preserves secret.
	wrongSec, _ := crypto.GenerateSessionToken()
	wrongRevokeFile := filepath.Join(dir, "wrong-revoke.txt")
	_ = os.WriteFile(wrongRevokeFile, []byte(rec.ID+"."+wrongSec+"\n"), 0o600)
	code, _, _ = runApp(t, srv, "", "revoke", "--host", "www.scaletag.top", "--revoke-file", wrongRevokeFile)
	if code != ExitServer {
		t.Fatalf("wrong revoke secret exit=%d want=%d", code, ExitServer)
	}

	// Valid plain Web revoke code succeeds (ExitOK = 0).
	plainRevokeFile := filepath.Join(dir, "plain-revoke.txt")
	_ = os.WriteFile(plainRevokeFile, []byte(rec.RevokeCode+"\n"), 0o600)
	code, _, stderr = runApp(t, srv, "", "revoke", "--host", "www.scaletag.top", "--revoke-file", plainRevokeFile)
	if code != ExitOK {
		t.Fatalf("valid revoke exit=%d want=%d stderr=%q", code, ExitOK, stderr)
	}

	// Repeat revoke fails (ExitServer = 4).
	code, _, _ = runApp(t, srv, "", "revoke", "--revoke-file", revokeOut)
	if code != ExitServer {
		t.Fatalf("repeat revoke exit=%d want=%d", code, ExitServer)
	}

	// Receive after revoke fails (ExitServer = 4).
	outAfterRevoke := filepath.Join(dir, "after-revoke.txt")
	code, _, _ = runApp(t, srv, "", "receive", "--url-file", urlOut, "--password-file", passOut, "--out", outAfterRevoke)
	if code != ExitServer {
		t.Fatalf("receive after revoke exit=%d want=%d", code, ExitServer)
	}
	t.Logf("verified revoke contract: wrong-code reject(4) -> plain Web revoke(0) -> repeat-revoke reject(4) -> receive-after-revoke reject(4)")
}

func TestContractLifecycle_LifetimesAndExpirySemantics_MockFixture(t *testing.T) {
	t.Logf("[MOCK/FIXTURE SCOPE] In-memory Secrex contract mock with deterministic clock advancement")
	srv := newMockSecrexServer()
	dir := t.TempDir()

	// Verify all 4 supported lifetimes (15m, 1h, 1d, 7d) succeed.
	for _, ttl := range []string{"15m", "1h", "1d", "7d"} {
		code, _, stderr := runApp(t, srv, "ttl test "+ttl, "send", "--expires", ttl, "--message-file", "-", "--json")
		if code != ExitOK {
			t.Fatalf("send --expires %s failed: exit=%d stderr=%q", ttl, code, stderr)
		}
	}

	// Case 1: Unread 15m link expires at 15m.
	urlUnread := filepath.Join(dir, "unread.url")
	passUnread := filepath.Join(dir, "unread.pass")
	code, _, stderr := runApp(t, srv, "unread expires", "send", "--expires", "15m", "--message-file", "-", "--url-out", urlUnread, "--password-out", passUnread)
	if code != ExitOK {
		t.Fatalf("send unread 15m exit=%d stderr=%q", code, stderr)
	}
	srv.Advance(15 * time.Minute)
	code, _, _ = runApp(t, srv, "", "receive", "--url-file", urlUnread, "--password-file", passUnread, "--out", filepath.Join(dir, "unread.out"))
	if code != ExitServer {
		t.Fatalf("expired unread link exit=%d want=%d", code, ExitServer)
	}

	// Case 2: Reading session capped by remaining unread deadline (14m elapsed on 15m link -> expires 1m later).
	urlCapped := filepath.Join(dir, "capped.url")
	passCapped := filepath.Join(dir, "capped.pass")
	sessCapped := filepath.Join(dir, "capped.sess")
	code, _, stderr = runApp(t, srv, "capped reading", "send", "--expires", "15m", "--message-file", "-", "--url-out", urlCapped, "--password-out", passCapped)
	if code != ExitOK {
		t.Fatalf("send capped 15m exit=%d stderr=%q", code, stderr)
	}
	srv.Advance(14 * time.Minute)
	code, _, stderr = runApp(t, srv, "", "receive", "--url-file", urlCapped, "--password-file", passCapped, "--session-out", sessCapped, "--out", filepath.Join(dir, "cap1.out"))
	if code != ExitOK {
		t.Fatalf("claim at 14m exit=%d stderr=%q", code, stderr)
	}
	srv.Advance(1 * time.Minute)
	code, _, _ = runApp(t, srv, "", "receive", "--url-file", urlCapped, "--password-file", passCapped, "--session-file", sessCapped, "--out", filepath.Join(dir, "cap2.out"))
	if code != ExitServer {
		t.Fatalf("reclaim past unread cap exit=%d want=%d", code, ExitServer)
	}

	// Case 3: 5-minute reading session expires after 5m even when unread TTL was 1h.
	urlSess := filepath.Join(dir, "sess.url")
	passSess := filepath.Join(dir, "sess.pass")
	sessFile := filepath.Join(dir, "sess.json")
	code, _, stderr = runApp(t, srv, "five min session", "send", "--expires", "1h", "--message-file", "-", "--url-out", urlSess, "--password-out", passSess)
	if code != ExitOK {
		t.Fatalf("send 1h exit=%d stderr=%q", code, stderr)
	}
	code, _, stderr = runApp(t, srv, "", "receive", "--url-file", urlSess, "--password-file", passSess, "--session-out", sessFile, "--out", filepath.Join(dir, "s1.out"))
	if code != ExitOK {
		t.Fatalf("claim 1h exit=%d stderr=%q", code, stderr)
	}
	srv.Advance(5 * time.Minute)
	code, _, _ = runApp(t, srv, "", "receive", "--url-file", urlSess, "--password-file", passSess, "--session-file", sessFile, "--out", filepath.Join(dir, "s2.out"))
	if code != ExitServer {
		t.Fatalf("reclaim past 5m session exit=%d want=%d", code, ExitServer)
	}
	t.Logf("verified expiry semantics: 15m/1h/1d/7d accepted, unread 15m expiry(4), session capped by unread deadline(4), 5m reading-session expiry(4)")
}

func TestExitCodesMatrix_0_2_3_4_5_6_MockFixture(t *testing.T) {
	t.Logf("[MOCK/FIXTURE SCOPE] Complete exit-code contract verification (0/2/3/4/5/6) using mock transport")
	srv := newMockSecrexServer()
	dir := t.TempDir()

	// ExitOK (0): help & send/receive with URL #fragment password.
	code, stdout, _ := runApp(t, srv, "", "--help")
	if code != ExitOK || !strings.Contains(stdout, "send") || !strings.Contains(stdout, "receive") {
		t.Fatalf("exit_code=0 (--help): got=%d", code)
	}
	t.Logf("[EXIT CODE] case=help expected=%d actual=%d", ExitOK, code)

	urlOut := filepath.Join(dir, "frag.url")
	passOut := filepath.Join(dir, "frag.pass")
	code, _, stderr := runApp(t, srv, "fragment test ok", "send", "--message-file", "-", "--url-out", urlOut, "--password-out", passOut)
	if code != ExitOK {
		t.Fatalf("send for fragment test failed: exit=%d stderr=%q", code, stderr)
	}
	rawURL, _ := os.ReadFile(urlOut)
	rawPW, _ := os.ReadFile(passOut)
	fragURLFile := filepath.Join(dir, "with-frag.url")
	_ = os.WriteFile(fragURLFile, []byte(strings.TrimSpace(string(rawURL))+"#"+strings.TrimSpace(string(rawPW))+"\n"), 0o600)
	code, gotText, stderr := runApp(t, srv, "", "receive", "--url-file", fragURLFile, "--stdout", "--end")
	if code != ExitOK || gotText != "fragment test ok" {
		t.Fatalf("receive with #fragment failed: exit=%d text=%q stderr=%q", code, gotText, stderr)
	}
	t.Logf("[EXIT CODE] case=receive_with_fragment_and_end expected=%d actual=%d", ExitOK, code)

	// ExitUsage (2): invalid CLI arguments, host, expires, missing targets, oversized text.
	oversizedMsg := filepath.Join(dir, "too-big.txt")
	_ = os.WriteFile(oversizedMsg, bytes.Repeat([]byte("a"), crypto.MaxTextBytes+1), 0o600)
	usageCases := []struct {
		name string
		args []string
	}{
		{"no_args", []string{}},
		{"unknown_cmd", []string{"bogus"}},
		{"positional_arg", []string{"send", "secret-in-argv"}},
		{"invalid_host", []string{"send", "--host", "evil.example.test", "--message-file", "-"}},
		{"invalid_expires", []string{"send", "--expires", "5m", "--message-file", "-"}},
		{"receive_no_output_target", []string{"receive", "--url-file", urlOut, "--password-file", passOut}},
		{"receive_out_and_stdout", []string{"receive", "--url-file", urlOut, "--password-file", passOut, "--out", filepath.Join(dir, "x.txt"), "--stdout"}},
		{"receive_end_and_session_out", []string{"receive", "--url-file", urlOut, "--password-file", passOut, "--stdout", "--end", "--session-out", filepath.Join(dir, "s.json")}},
		{"oversized_message", []string{"send", "--message-file", oversizedMsg}},
	}
	for _, tc := range usageCases {
		c, _, _ := runApp(t, srv, "x", tc.args...)
		if c != ExitUsage {
			t.Fatalf("usage case %s: exit=%d want=%d", tc.name, c, ExitUsage)
		}
		t.Logf("[EXIT CODE] case=usage_%s expected=%d actual=%d", tc.name, ExitUsage, c)
	}

	// ExitNetwork (3): transport error (TLS / redirect / DNS / timeout).
	srv.nextTransportErr = &transport.Error{Message: "network transport error: TLS certificate verification failed", ExitCode: 60}
	code, _, _ = runApp(t, srv, "hello", "send", "--message-file", "-")
	if code != ExitNetwork {
		t.Fatalf("network error case: exit=%d want=%d", code, ExitNetwork)
	}
	t.Logf("[EXIT CODE] case=network_transport_error expected=%d actual=%d", ExitNetwork, code)

	// ExitServer (4): HTTP 404 / 409 / 429 / 503.
	for _, status := range []int{404, 409, 429, 503} {
		srv.nextStatus = status
		srv.nextStatusBody = `{"error":"simulated server error"}`
		c, _, _ := runApp(t, srv, "hello", "send", "--message-file", "-")
		if c != ExitServer {
			t.Fatalf("server HTTP %d: exit=%d want=%d", status, c, ExitServer)
		}
		t.Logf("[EXIT CODE] case=server_http_%d expected=%d actual=%d", status, ExitServer, c)
	}

	// ExitCrypto (5): AEAD authentication failure on tampered ciphertext.
	urlCrypto := filepath.Join(dir, "crypto.url")
	passCrypto := filepath.Join(dir, "crypto.pass")
	code, _, _ = runApp(t, srv, "aead check", "send", "--message-file", "-", "--url-out", urlCrypto, "--password-out", passCrypto)
	if code != ExitOK {
		t.Fatalf("send for crypto error test failed: %d", code)
	}
	srv.tamperClaimResp = func(resp *protocol.ClaimResponse) {
		raw, err := crypto.DecodeBase64URL(resp.Body)
		if err == nil && len(raw) > 0 {
			raw[0] ^= 0xff
			resp.Body = crypto.EncodeBase64URL(raw)
		}
	}
	code, _, _ = runApp(t, srv, "", "receive", "--url-file", urlCrypto, "--password-file", passCrypto, "--out", filepath.Join(dir, "crypto-fail.out"))
	srv.tamperClaimResp = nil
	if code != ExitCrypto {
		t.Fatalf("tampered ciphertext case: exit=%d want=%d", code, ExitCrypto)
	}
	t.Logf("[EXIT CODE] case=crypto_aead_auth_failure expected=%d actual=%d", ExitCrypto, code)

	// ExitFile (6): missing input file & output collision.
	code, _, _ = runApp(t, srv, "", "send", "--message-file", filepath.Join(dir, "does-not-exist.txt"))
	if code != ExitFile {
		t.Fatalf("missing message file: exit=%d want=%d", code, ExitFile)
	}
	t.Logf("[EXIT CODE] case=file_missing_input expected=%d actual=%d", ExitFile, code)

	existingOut := filepath.Join(dir, "already-exists.txt")
	_ = os.WriteFile(existingOut, []byte("preserve"), 0o600)
	code, _, _ = runApp(t, srv, "", "receive", "--url-file", urlCrypto, "--password-file", passCrypto, "--out", existingOut)
	if code != ExitFile {
		t.Fatalf("existing output collision: exit=%d want=%d", code, ExitFile)
	}
	t.Logf("[EXIT CODE] case=file_existing_output_collision expected=%d actual=%d", ExitFile, code)
}

func TestSecurityAndAntiLeakage_WrongPasswordTamperDangerousPaths_MockFixture(t *testing.T) {
	t.Logf("[MOCK/FIXTURE SCOPE] Security & anti-leakage verification (wrong password, ciphertext tamper, dangerous attachment paths)")
	srv := newMockSecrexServer()
	dir := t.TempDir()

	sentinelTitle := "SENTINEL_TITLE_4e3d2c1b"
	sentinelText := "SENTINEL_SECRET_TEXT_9f8a7b6c\nLine2_Sensitive"
	sentinelFile := []byte("SENTINEL_FILE_BYTES_1a2b3c4d\x00\xff")

	titleFile := filepath.Join(dir, "s-title.txt")
	msgFile := filepath.Join(dir, "s-msg.txt")
	attFile := filepath.Join(dir, "safe.bin")
	urlOut := filepath.Join(dir, "s.url")
	passOut := filepath.Join(dir, "s.pass")
	_ = os.WriteFile(titleFile, []byte(sentinelTitle), 0o600)
	_ = os.WriteFile(msgFile, []byte(sentinelText), 0o600)
	_ = os.WriteFile(attFile, sentinelFile, 0o600)

	code, _, stderr := runApp(t, srv, "", "send", "--title-file", titleFile, "--message-file", msgFile, "--attach", attFile, "--url-out", urlOut, "--password-out", passOut)
	if code != ExitOK {
		t.Fatalf("send failed: exit=%d stderr=%q", code, stderr)
	}

	wrongPW := crypto.EncodeBase64URL(bytes.Repeat([]byte{0x77}, crypto.PasswordBytes))
	wrongPWFile := filepath.Join(dir, "wrong.pass")
	_ = os.WriteFile(wrongPWFile, []byte(wrongPW+"\n"), 0o600)

	assertNoLeaks := func(label, stdout, stderr string, extraSecrets ...string) {
		combined := stdout + "\n" + stderr
		for _, s := range append([]string{sentinelTitle, sentinelText, "SENTINEL_SECRET_TEXT_9f8a7b6c", "SENTINEL_FILE_BYTES_1a2b3c4d"}, extraSecrets...) {
			if s != "" && strings.Contains(combined, s) {
				t.Fatalf("[%s] sensitive content leaked to stdout/stderr", label)
			}
		}
	}

	// 1. Wrong password rejected by server claim verifier -> ExitServer (4), zero leaks, zero disk writes.
	outA := filepath.Join(dir, "outA.txt")
	attDirA := filepath.Join(dir, "attA")
	_ = os.Mkdir(attDirA, 0o700)
	code, stdout, stderr := runApp(t, srv, "", "receive", "--url-file", urlOut, "--password-file", wrongPWFile, "--out", outA, "--attachments-dir", attDirA)
	if code != ExitServer {
		t.Fatalf("wrong password (server claim check): exit=%d want=%d", code, ExitServer)
	}
	assertNoLeaks("wrong_password_server", stdout, stderr, wrongPW)
	if _, err := os.Stat(outA); !os.IsNotExist(err) {
		t.Fatalf("wrong password created outA")
	}
	if entries, _ := os.ReadDir(attDirA); len(entries) != 0 {
		t.Fatalf("wrong password wrote files to attDirA")
	}

	// 2. Wrong password when server returns ciphertext anyway -> ExitCrypto (5), zero leaks, zero disk writes.
	srv.bypassClaimAuth = true
	outB := filepath.Join(dir, "outB.txt")
	titleB := filepath.Join(dir, "titleB.txt")
	sessB := filepath.Join(dir, "sessB.json")
	attDirB := filepath.Join(dir, "attB")
	_ = os.Mkdir(attDirB, 0o700)
	code, stdout, stderr = runApp(t, srv, "", "receive", "--url-file", urlOut, "--password-file", wrongPWFile, "--out", outB, "--title-out", titleB, "--session-out", sessB, "--attachments-dir", attDirB)
	srv.bypassClaimAuth = false
	if code != ExitCrypto {
		t.Fatalf("wrong password (client AEAD check): exit=%d want=%d", code, ExitCrypto)
	}
	assertNoLeaks("wrong_password_aead", stdout, stderr, wrongPW)
	for _, p := range []string{outB, titleB, sessB} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("AEAD failure created file %s", p)
		}
	}
	if entries, _ := os.ReadDir(attDirB); len(entries) != 0 {
		t.Fatalf("AEAD failure wrote files to attDirB")
	}

	// 3. Dangerous attachment paths crafted in authenticated v2 payload -> ExitFile (6), zero stdout, zero disk writes!
	dangerousNames := []string{
		"../escape.txt",
		"/etc/passwd",
		"subdir/nested.bin",
		"CON.txt",
	}
	for i, badName := range dangerousNames {
		srvBad := newMockSecrexServer()
		id, pw, claim, env := craftRawV2Payload(t, sentinelTitle, sentinelText, badName, sentinelFile)
		srvBad.records[id] = &mockRecord{
			id:           id,
			claim:        claim,
			body:         env.Body,
			bodyNonce:    env.BodyNonce,
			wrapped:      env.Wrapped,
			wrapNonce:    env.WrapNonce,
			pendingUntil: srvBad.now.Add(time.Hour),
			state:        "pending",
		}
		caseDir := filepath.Join(dir, "danger-case-"+string(rune('a'+i)))
		attDir := filepath.Join(caseDir, "attachments")
		_ = os.MkdirAll(attDir, 0o700)
		uFile := filepath.Join(caseDir, "u.url")
		pFile := filepath.Join(caseDir, "p.pass")
		outFile := filepath.Join(caseDir, "plain.txt")
		titleFileOut := filepath.Join(caseDir, "title.txt")
		sessFileOut := filepath.Join(caseDir, "sess.json")
		_ = os.WriteFile(uFile, []byte("https://scaletag.top/secrex/"+id+"\n"), 0o600)
		_ = os.WriteFile(pFile, []byte(pw+"\n"), 0o600)

		code, stdout, stderr = runApp(t, srvBad, "",
			"receive",
			"--url-file", uFile,
			"--password-file", pFile,
			"--out", outFile,
			"--title-out", titleFileOut,
			"--session-out", sessFileOut,
			"--attachments-dir", attDir,
		)
		if code != ExitFile {
			t.Fatalf("dangerous attachment %q: exit=%d want=%d stderr=%q", badName, code, ExitFile, stderr)
		}
		if stdout != "" {
			t.Fatalf("dangerous attachment %q: expected empty stdout, got %d bytes", badName, len(stdout))
		}
		assertNoLeaks("dangerous_path_"+badName, stdout, stderr, pw, badName)
		for _, p := range []string{outFile, titleFileOut, sessFileOut, filepath.Join(caseDir, "escape.txt")} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("dangerous attachment %q created file %s", badName, p)
			}
		}
		if entries, _ := os.ReadDir(attDir); len(entries) != 0 {
			t.Fatalf("dangerous attachment %q left %d files in attDir", badName, len(entries))
		}
		t.Logf("[SECURITY PASS] dangerous_attachment=%q exit_code=%d stdout_bytes=0 leaks=0 disk_writes=0", badName, code)
	}
}
