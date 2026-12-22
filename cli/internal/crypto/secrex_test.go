package crypto

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestGoCryptoBundleRoundTripAndBackwardCompat(t *testing.T) {
	title := "测试标题：Secrex Go CLI"
	text := "第一行中文消息\n第二行包含换行符\nThird line ASCII"
	binData := []byte{0x00, 0x01, 0x02, 0x00, 0x00, 0x7f, 0x80, 0xfe, 0xff, 0x00}

	sealed, err := EncryptSecretBundle(BundleInput{
		Title: title,
		Text:  text,
		Files: []BundleFileInput{{Name: "nul-payload.bin", Type: "application/octet-stream", Bytes: binData}},
	})
	if err != nil {
		t.Fatalf("EncryptSecretBundle failed: %v", err)
	}

	derivedClaim, err := DeriveClaim(sealed.ID, sealed.Password)
	if err != nil {
		t.Fatalf("DeriveClaim failed: %v", err)
	}
	if derivedClaim != sealed.Payload.Claim {
		t.Fatalf("DeriveClaim mismatch")
	}

	dec, err := DecryptSecretBundle(sealed.ID, sealed.Password, sealed.Payload)
	if err != nil {
		t.Fatalf("DecryptSecretBundle failed: %v", err)
	}
	defer dec.Wipe()

	if !dec.Compressed || dec.Title != title || dec.Text != text || len(dec.Files) != 1 {
		t.Fatalf("unexpected decrypted v2 bundle metadata: compressed=%v title=%q text_len=%d files=%d", dec.Compressed, dec.Title, len(dec.Text), len(dec.Files))
	}
	if !bytes.Equal(dec.Files[0].Bytes, binData) {
		t.Fatalf("decrypted binary attachment bytes mismatch")
	}
	gotHash := sha256.Sum256(dec.Files[0].Bytes)
	wantHash := sha256.Sum256(binData)
	t.Logf("v2 Go->Go round-trip verified: text_bytes=%d bin_bytes=%d bin_sha256=%s", len(dec.Text), len(dec.Files[0].Bytes), hex.EncodeToString(gotHash[:]))
	if gotHash != wantHash {
		t.Fatalf("SHA-256 mismatch")
	}

	// Legacy raw UTF-8 secret (no magic header).
	legacyText := "Legacy raw UTF-8\n中文支持"
	legacySealed, err := encryptPlaintextBytes([]byte(legacyText))
	if err != nil {
		t.Fatalf("encryptPlaintextBytes legacy failed: %v", err)
	}
	legacyDec, err := DecryptSecretBundle(legacySealed.ID, legacySealed.Password, legacySealed.Payload)
	if err != nil {
		t.Fatalf("DecryptSecretBundle legacy failed: %v", err)
	}
	if legacyDec.Compressed || legacyDec.Title != "" || legacyDec.Text != legacyText || len(legacyDec.Files) != 0 {
		t.Fatalf("unexpected legacy decrypted bundle: %+v", legacyDec)
	}

	// Legacy v1 single-file bundle (version 0x01).
	v1Bytes := []byte{0x00, 0xaa, 0xbb, 0x00}
	v1Header, err := json.Marshal(map[string]any{
		"v":    1,
		"text": "v1 note\nline2",
		"file": map[string]any{"name": "legacy.bin", "type": "application/octet-stream", "size": len(v1Bytes)},
	})
	if err != nil {
		t.Fatalf("marshal v1 header failed: %v", err)
	}
	var container bytes.Buffer
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(v1Header)))
	container.Write(lenBuf[:])
	container.Write(v1Header)
	container.Write(v1Bytes)
	gzBytes, err := CompressBytes(container.Bytes())
	if err != nil {
		t.Fatalf("CompressBytes v1 failed: %v", err)
	}
	v1Magic := []byte{0x00, 0x53, 0x58, 0x46, BundleVersionV1, BundleFlagGzip, 0xff, 0xfe}
	v1Sealed, err := encryptPlaintextBytes(append(v1Magic, gzBytes...))
	if err != nil {
		t.Fatalf("encryptPlaintextBytes v1 failed: %v", err)
	}
	v1Dec, err := DecryptSecretBundle(v1Sealed.ID, v1Sealed.Password, v1Sealed.Payload)
	if err != nil {
		t.Fatalf("DecryptSecretBundle v1 failed: %v", err)
	}
	defer v1Dec.Wipe()
	if !v1Dec.Compressed || v1Dec.Text != "v1 note\nline2" || len(v1Dec.Files) != 1 || !bytes.Equal(v1Dec.Files[0].Bytes, v1Bytes) {
		t.Fatalf("unexpected v1 decrypted bundle")
	}

	// Revoke credentials and Wipe verification.
	creds, err := GenerateRevokeCredentials(sealed.ID)
	if err != nil {
		t.Fatalf("GenerateRevokeCredentials failed: %v", err)
	}
	if !strings.HasPrefix(creds.Code, sealed.ID+".") || ComputeRevokeVerifier(sealed.ID, creds.Secret) != creds.Verifier {
		t.Fatalf("revoke verifier mismatch")
	}
	buf := []byte{1, 2, 3, 4, 5}
	Wipe(buf)
	for i, b := range buf {
		if b != 0 {
			t.Fatalf("Wipe failed at index %d", i)
		}
	}
	t.Logf("verified v2, legacy UTF-8, v1 single-file compat, revoke verifier, and memory Wipe")
}

func TestGoCryptoSecurityRejectsTamperingWrongKeyAndGzipBomb(t *testing.T) {
	sealed, err := EncryptSecretBundle(BundleInput{
		Title: "Auth Test",
		Text:  "Sensitive text",
		Files: []BundleFileInput{{Name: "a.bin", Type: "application/octet-stream", Bytes: []byte{0x00, 0x42}}},
	})
	if err != nil {
		t.Fatalf("EncryptSecretBundle failed: %v", err)
	}

	// Wrong password.
	wrongPW := EncodeBase64URL(bytes.Repeat([]byte{0x5a}, PasswordBytes))
	if _, err := DecryptSecretBundle(sealed.ID, wrongPW, sealed.Payload); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("wrong password error = %v, want ErrAuthFailed", err)
	}

	// Tampered ciphertext body.
	rawBody, err := DecodeBase64URL(sealed.Payload.Body)
	if err != nil {
		t.Fatalf("DecodeBase64URL body failed: %v", err)
	}
	rawBody[0] ^= 0xff
	tamperedBody := sealed.Payload
	tamperedBody.Body = EncodeBase64URL(rawBody)
	if _, err := DecryptSecretBundle(sealed.ID, sealed.Password, tamperedBody); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("tampered body error = %v, want ErrAuthFailed", err)
	}

	// Tampered wrapped DEK.
	rawWrapped, err := DecodeBase64URL(sealed.Payload.Wrapped)
	if err != nil {
		t.Fatalf("DecodeBase64URL wrapped failed: %v", err)
	}
	rawWrapped[0] ^= 0x01
	tamperedWrap := sealed.Payload
	tamperedWrap.Wrapped = EncodeBase64URL(rawWrapped)
	if _, err := DecryptSecretBundle(sealed.ID, sealed.Password, tamperedWrap); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("tampered wrapped key error = %v, want ErrAuthFailed", err)
	}

	// Tampered bodyNonce & mismatched ID (AAD binding).
	tamperedNonce := sealed.Payload
	tamperedNonce.BodyNonce = EncodeBase64URL(bytes.Repeat([]byte{0x11}, NonceBytes))
	if _, err := DecryptSecretBundle(sealed.ID, sealed.Password, tamperedNonce); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("tampered bodyNonce error = %v, want ErrAuthFailed", err)
	}
	otherID := EncodeBase64URL(bytes.Repeat([]byte{0x22}, IDBytes))
	if _, err := DecryptSecretBundle(otherID, sealed.Password, sealed.Payload); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("mismatched id AAD error = %v, want ErrAuthFailed", err)
	}

	// Gzip bomb exceeding MaxUncompressedBundleBytes.
	var gzBuf bytes.Buffer
	gw, err := gzip.NewWriterLevel(&gzBuf, gzip.BestCompression)
	if err != nil {
		t.Fatalf("gzip.NewWriterLevel failed: %v", err)
	}
	chunk := bytes.Repeat([]byte{'A'}, 65536)
	written := 0
	for written <= MaxUncompressedBundleBytes+65536 {
		n, err := gw.Write(chunk)
		if err != nil {
			t.Fatalf("gzip write failed: %v", err)
		}
		written += n
	}
	if err := gw.Close(); err != nil {
		t.Fatalf("gzip close failed: %v", err)
	}
	bombPlain := append(append([]byte{}, bundleMagicHeaderV2[:]...), gzBuf.Bytes()...)
	bombSealed, err := encryptPlaintextBytes(bombPlain)
	if err != nil {
		t.Fatalf("encryptPlaintextBytes bomb failed: %v", err)
	}
	if _, err := DecryptSecretBundle(bombSealed.ID, bombSealed.Password, bombSealed.Payload); !errors.Is(err, ErrInvalidBundle) {
		t.Fatalf("gzip bomb error = %v, want ErrInvalidBundle", err)
	}

	// Input limit validation.
	if _, err := EncryptSecretBundle(BundleInput{Text: "   "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty input error = %v, want ErrInvalidInput", err)
	}
	if _, err := EncryptSecretBundle(BundleInput{Text: strings.Repeat("x", MaxTextBytes+1)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized text error = %v, want ErrInvalidInput", err)
	}
	if _, err := EncryptSecretBundle(BundleInput{Title: strings.Repeat("a", MaxTitleChars+1), Text: "ok"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized title error = %v, want ErrInvalidInput", err)
	}
	if _, err := EncryptSecretBundle(BundleInput{Files: make([]BundleFileInput, MaxFiles+1)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf(">3 files error = %v, want ErrInvalidInput", err)
	}
	if _, err := EncryptSecretBundle(BundleInput{Files: []BundleFileInput{{Name: "big.bin", Bytes: make([]byte, MaxFileBytes+1)}}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf(">1 MiB file error = %v, want ErrInvalidInput", err)
	}
	t.Logf("verified AEAD rejection (wrong password, tampered body/wrapped/nonce/ID), gzip bomb defense, and input size caps")
}
